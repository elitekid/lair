// Shared scenario utilities for isolated backend sessions, normalized recordings and baseline I/O.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeSandbox, startBackend } from './backend.mjs';
import { createNormalizer, timesOutsideRange } from './normalize.mjs';
import { dumpTables, sortDumpRows } from './tables.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASELINE_DIR = resolve(HERE, '..', 'baselines');

export const baselineDir = () => resolve(process.env.LAIR_CHAR_BASELINE_DIR || DEFAULT_BASELINE_DIR);
export const recording = () => process.env.LAIR_CHAR_RECORD === '1';

/** Wait only until Date.now changes to prevent two saves sharing a timestamp. */
export async function untilClockMoves(since = Date.now()) {
  while (Date.now() <= since) await new Promise(resolve => setImmediate(resolve));
}

/**
 * Compare or record baselines. Write only with LAIR_CHAR_RECORD=1 and refuse to overwrite existing files.
 * Normal runs fail if the baseline is missing.
 * adjust(expected) returns the value to compare with where a platform differs from the recording. Recording ignores it.
 */
export function checkBaseline(name, actual, adjust) {
  const file = join(baselineDir(), `${name}.json`);
  const plain = JSON.parse(JSON.stringify(actual));
  if (recording()) {
    if (existsSync(file)) assert.fail(`기준값이 이미 있어 기록을 거절했어: ${file} (덮어쓰려면 파일을 지운 뒤 기록해)`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(plain, null, 2)}\n`, { flag: 'wx' });
    return;
  }
  if (!existsSync(file)) assert.fail(`기준값 없음: ${file} (LAIR_CHAR_RECORD=1 로 한 번 기록해)`);
  const expected = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepStrictEqual(plain, adjust ? adjust(expected) : expected);
}

/**
 * Isolate one scenario with temporary data and home directories. Close and clean up when fn finishes.
 * session.call(label, request) appends normalized responses to session.steps and returns the original response.
 */
export async function withSession(fn, { sandbox, normalizer: shared } = {}) {
  const box = sandbox ?? await makeSandbox();
  const normalizer = shared ?? createNormalizer();
  // Replace temporary paths, including resolved symlinks, with placeholders to keep them out of baselines.
  for (const [path, label] of [[box.directory, '<dir>'], [box.root, '<root>']]) {
    normalizer.addLiteral(path, label);
    try { normalizer.addLiteral(realpathSync(path), label); } catch { /* Keep only the original path if missing. */ }
  }
  const startedAt = Date.now();
  let backend = null;
  const session = {
    directory: box.directory,
    root: box.root,
    normalizer,
    steps: [],
    start: async ({ hostContext } = {}) => { backend = await startBackend({ directory: box.directory, home: box.home, root: box.root, ...(box.workerFile ? { workerFile: box.workerFile } : {}), ...(hostContext ? { hostContext } : {}) }); },
    call: async (label, request, options) => {
      // New response timestamps must fall between request start and completion.
      const before = Date.now();
      const response = await backend.request(request, options);
      // Use options.since for reads first exposing earlier changes such as board updatedAt omitted from mutation responses. Keep it local to the harness.
      const range = { before: options?.since ?? before, after: Date.now() };
      session.steps.push({ step: label, request: normalizer.normalize(request, `${label}.request`, range), response: normalizer.normalize(response, label, range) });
      return response;
    },
    /** Return the response without recording it. */
    raw: (request, options) => backend.request(request, options),
    /** Main-process messages to the backend, e.g. { kind: 'ui-locale', locale, uiLanguage }, receive no response. */
    post: (message) => backend.post(message),
    /** Last 200 backend stdout and stderr chunks captured by the harness. Cross-stream ordering is unspecified. */
    output: () => backend?.output() ?? '',
    close: async () => { if (backend) await backend.close(); },
    /** Kill the backend as if the app died. Call start afterwards. */
    crash: async () => { await backend.crash(); backend = null; },
    /**
     * Normalize the table dump and sort only rows into stable order. Timestamps must fall between since and dump time.
     * Earlier responses establish aliases so identical inputs produce consistent order.
     */
    dump: (tables, label = 'rows', since = startedAt) => {
      const raw = dumpTables(box.directory, tables);
      return sortDumpRows(normalizer.normalize(raw, label, { before: since, after: Date.now() }));
    },
    /** Raw dump with variable row order. Use dump for comparisons and recordings. */
    rawDump: (tables) => dumpTables(box.directory, tables),
    /** Check timestamp ranges and creation at or before modification. Default missing ranges to since through now. */
    assertTimes: (since = startedAt) => {
      const outside = timesOutsideRange(normalizer.times, since, Date.now());
      assert.deepStrictEqual(outside, [], '시각이 요청 전후 범위 밖이야');
      assert.deepStrictEqual(normalizer.orderViolations, [], '생성 시각이 수정 시각보다 늦어');
    },
  };
  let failed = false;
  try {
    await session.start();
    return await fn(session);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { await session.close(); } catch (error) { if (!failed) throw error; } finally { if (!sandbox) await box.remove(); }
  }
}

export { makeSandbox, startBackend };
