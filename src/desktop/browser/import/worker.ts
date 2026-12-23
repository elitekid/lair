// Import utilityProcess entry point. Keep stdout and stderr silent.
import type { BrowserImportError } from '../../../shared/browser-import';
import { detectBrowsers } from './detect';
import { openFirefoxKeys } from './firefox-nss';
import { readFirefoxCookies, readFirefoxLogins } from './firefox-read';
import { readPasswordFile } from './file-read';
import { readChromium } from './chromium-read';
import { ImportFailure } from './protocol';
import type { DetectedBrowser, ImportPart, ImportSink, ReadContext, WorkerEvent, WorkerRequest } from './protocol';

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

async function run(req: WorkerRequest): Promise<void> {
  const found = await detectBrowsers(req.platform, req.home, req.env);
  if (req.op === 'sources') {
    send({ t: 'sources', browsers: found.map(publicBrowser) });
    send({ t: 'done' });
    return;
  }
  const ctx: ReadContext = { platform: req.platform, tempDir: req.tempDir, sink };

  if (req.source.kind === 'file') {
    const { file } = req.source;
    sink.phase('reading-passwords');
    await readPart('passwords', () => readPasswordFile(file.path, ctx, file));
    send({ t: 'done' });
    return;
  }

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
