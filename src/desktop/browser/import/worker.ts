// Import utilityProcess entry point. Keep stdout and stderr silent.
// native/checkpoints/browser_import*.pruv holds the job; this shell posts its events and waits for cookie acks.
import type { BrowserImportError } from '../../../shared/browser-import';
import { storeNative } from '../../../backend/store-native';
import type { FileIdentity } from './file-identity';
import type { DetectedBrowser, WorkerEvent, WorkerRequest } from './protocol';

declare const importJob: unique symbol;
interface ImportJob { readonly [importJob]: true }

interface ImportNative {
  browserSources(request: { platform: string; home: string; local: string; roaming: string; config: string }): Promise<string>;
  biOpen(ask: {
    platform: string; home: string; local: string; roaming: string; config: string; tempDir: string;
    browserId: string; profileId: string; passwords: boolean; cookies: boolean; primary: string;
    security: string; secretTool: string; kwalletQuery: string; powershell: string;
  }): ImportJob;
  biOpenFile(path: string, expected: Pick<FileIdentity, 'realPath' | 'dev' | 'ino' | 'size' | 'mtimeMs'>): ImportJob;
  biNext(job: ImportJob, flag: { cancel(): void }): Promise<string>;
  PruvCancel: new () => { cancel(): void };
}

const port = process.parentPort!;
const send = (e: WorkerEvent): void => port.postMessage(e);

// Wait for main process ack after each cookie batch.
let earlyAcks = 0;
let waiter: (() => void) | null = null;
port.on('message', e => {
  if ((e.data as { t?: unknown } | null)?.t !== 'ack') return;
  if (waiter) { const w = waiter; waiter = null; w(); } else earlyAcks++;
});

function acked(): Promise<void> {
  if (earlyAcks > 0) { earlyAcks--; return Promise.resolve(); }
  return new Promise<void>(resolve => { waiter = resolve; });
}

/** Allow pending messages to drain before exit. */
function finish(code: number): void {
  setTimeout(() => process.exit(code), 100);
}

const publicBrowser = (b: DetectedBrowser) => ({
  id: b.id, family: b.family, label: b.label,
  profiles: b.profiles.map(p => ({ id: p.id, name: p.name, logins: p.logins, cookies: p.cookies })),
});

const places = ({ platform, home, env }: Pick<WorkerRequest, 'platform' | 'home' | 'env'>) => ({
  platform, home, local: env.LOCALAPPDATA ?? '', roaming: env.APPDATA ?? '', config: env.XDG_CONFIG_HOME ?? '',
});

function open(native: ImportNative, req: Extract<WorkerRequest, { op: 'read' }>): ImportJob {
  if (req.source.kind === 'file') return native.biOpenFile(req.source.file.path, req.source.file);
  return native.biOpen({
    ...places(req), tempDir: req.tempDir, browserId: req.source.browserId, profileId: req.source.profileId,
    passwords: req.passwords, cookies: req.cookies, primary: req.primaryPassword ?? '',
    security: '/usr/bin/security', secretTool: 'secret-tool', kwalletQuery: 'kwallet-query', powershell: 'powershell.exe',
  });
}

async function run(req: WorkerRequest): Promise<void> {
  const native = storeNative<ImportNative>();
  if (req.op === 'sources') {
    const browsers = JSON.parse(await native.browserSources(places(req))) as DetectedBrowser[];
    send({ t: 'sources', browsers: browsers.map(publicBrowser) });
    send({ t: 'done' });
    return;
  }
  const job = open(native, req);
  const flag = new native.PruvCancel();
  for (;;) {
    const text = await native.biNext(job, flag);
    if (!text) return;
    const event = JSON.parse(text) as WorkerEvent;
    send(event);
    if (event.t === 'cookies') await acked();
  }
}

/** Report only codes for uncaught failures. */
function fail(): void {
  const error: BrowserImportError = 'failed';
  send({ t: 'fatal', error });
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
