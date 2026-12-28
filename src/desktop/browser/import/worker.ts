// Import utilityProcess entry point. Keep stdout and stderr silent.
import type { BrowserImportError } from '../../../shared/browser-import';
import { storeNative } from '../../../backend/store-native';
import type { FileIdentity } from './file-identity';
import { openFirefoxKeys } from './firefox-nss';
import { readFirefoxCookies, readFirefoxLogins } from './firefox-read';
import { readChromium } from './chromium-read';
import { ImportFailure } from './protocol';
import type { DetectedBrowser, ImportLogin, ImportPart, ImportSink, ReadContext, WorkerEvent, WorkerRequest } from './protocol';

interface ImportNative {
  browserSources(request: { platform: string; home: string; local: string; roaming: string; config: string }): Promise<string>;
  browserFile(path: string, expected: Pick<FileIdentity, 'realPath' | 'dev' | 'ino' | 'size' | 'mtimeMs'>):
    Promise<{ error: '' | 'bad-file' | 'not-found'; batches: string[]; empty: number }>;
}

const port = process.parentPort!;
const send = (e: WorkerEvent): void => port.postMessage(e);
const codeOf = (e: unknown): BrowserImportError => (e instanceof ImportFailure ? e.code : 'failed');

// Wait for main process ack after each cookie batch.
let earlyAcks = 0;
let waiter: (() => void) | null = null;
port.on('message', e => {
  if ((e.data as { t?: unknown } | null)?.t !== 'ack') return;
  if (waiter) { const w = waiter; waiter = null; w(); } else earlyAcks++;
});

const sink: ImportSink = {
  logins: items => send({ t: 'logins', items }),
  cookies: items => {
    send({ t: 'cookies', items });
    if (earlyAcks > 0) { earlyAcks--; return Promise.resolve(); }
    return new Promise<void>(resolve => { waiter = resolve; });
  },
  skip: (part, reason, count) => send({ t: 'skip', part, reason, count }),
  phase: phase => send({ t: 'phase', phase }),
};

/** Allow pending messages to drain before exit. */
function finish(code: number): void {
  setTimeout(() => process.exit(code), 100);
}

const publicBrowser = (b: DetectedBrowser) => ({
  id: b.id, family: b.family, label: b.label,
  profiles: b.profiles.map(p => ({ id: p.id, name: p.name, logins: p.logins, cookies: p.cookies })),
});

async function readPart(part: ImportPart, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    send({ t: 'part-done', part });
  } catch (e) {
    send({ t: 'part-done', part, error: codeOf(e) });
  }
}

async function sources({ platform, home, env }: Pick<WorkerRequest, 'platform' | 'home' | 'env'>): Promise<DetectedBrowser[]> {
  return JSON.parse(await storeNative<ImportNative>().browserSources({
    platform, home, local: env.LOCALAPPDATA ?? '', roaming: env.APPDATA ?? '', config: env.XDG_CONFIG_HOME ?? '',
  })) as DetectedBrowser[];
}

async function run(req: WorkerRequest): Promise<void> {
  if (req.op === 'sources') {
    send({ t: 'sources', browsers: (await sources(req)).map(publicBrowser) });
    send({ t: 'done' });
    return;
  }
  if (req.source.kind === 'file') {
    const { file } = req.source;
    sink.phase('reading-passwords');
    await readPart('passwords', async () => {
      const result = await storeNative<ImportNative>().browserFile(file.path, file);
      if (result.error) throw new ImportFailure(result.error);
      for (const batch of result.batches) sink.logins(JSON.parse(batch) as ImportLogin[]);
      if (result.empty) sink.skip('passwords', 'no-password', result.empty);
    });
    send({ t: 'done' });
    return;
  }

  const found = await sources(req);
  const ctx: ReadContext = { platform: req.platform, tempDir: req.tempDir, sink };
  const { browserId, profileId } = req.source;
  const browser = found.find(b => b.id === browserId);
  const profile = browser?.profiles.find(p => p.id === profileId);
  if (!browser || !profile) {
    send({ t: 'fatal', error: 'not-found' });
    return;
  }

  if (browser.family === 'chromium') {
    sink.phase('keys');
    await readChromium(browser, profile, ctx, { passwords: req.passwords, cookies: req.cookies }, (part, error) => {
      send(error ? { t: 'part-done', part, error } : { t: 'part-done', part });
    });
    send({ t: 'done' });
    return;
  }

  if (req.passwords) {
    sink.phase('keys');
    let keys: Awaited<ReturnType<typeof openFirefoxKeys>> | null = null;
    try {
      keys = await openFirefoxKeys(profile, req.primaryPassword, ctx);
    } catch (e) {
      const code = codeOf(e);
      if (code === 'primary-required' || code === 'primary-wrong') {
        send({ t: 'fatal', error: code });
        return;
      }
      send({ t: 'part-done', part: 'passwords', error: code });
    }
    if (keys) {
      const k = keys;
      sink.phase('reading-passwords');
      await readPart('passwords', () => readFirefoxLogins(profile, k, ctx));
    }
  }
  if (req.cookies) {
    sink.phase('reading-cookies');
    await readPart('cookies', () => readFirefoxCookies(profile, ctx));
  }
  send({ t: 'done' });
}

/** Report only codes for uncaught failures. */
function fail(e: unknown): void {
  send({ t: 'fatal', error: codeOf(e) });
  finish(1);
}

process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

port.once('message', e => {
  run(e.data as WorkerRequest).then(
    () => finish(0),
    fail,
  );
});
