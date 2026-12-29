import { withJsonReplies } from './door-json';
import { startBackendRuntime, type DoorPort, type ParentPort } from './runtime';
import { acceptHiddenPtyEvent, bindHiddenPty } from './hidden-pty';
import { dropInheritedAgentEnv } from '../host/inherited-env';
import { UPDATE_JOB_ID } from './backup';
import { setLogForward } from './app-log';
import { acceptStartupMark, startupRecord } from './startup-record';
import { WireError, wireOf } from '../shared/i18n/wire';

/** Raw Electron utilityProcess parentPort and transferred MessagePort types. Normalize only in this adapter. */
interface ElectronParentPort {
  postMessage(message: unknown, transfer?: ElectronDoorPort[]): void;
  on(event: 'message', callback: (event: { data: unknown; ports?: ElectronDoorPort[] }) => void): void;
}
interface ElectronDoorPort {
  postMessage(message: unknown): void;
  on(event: 'message', callback: (event: { data: unknown }) => void): void;
  on(event: 'close', callback: () => void): void;
  start(): void;
  close(): void;
}

function wrapDoorPort(native: ElectronDoorPort): DoorPort {
  return withJsonReplies({
    postMessage: message => native.postMessage(message),
    onMessage: callback => native.on('message', event => callback(event.data)),
    onClose: callback => native.on('close', callback),
    start: () => native.start(),
    close: () => native.close(),
  });
}

function adaptParentPort(electron: ElectronParentPort): ParentPort {
  return {
    postMessage: message => electron.postMessage(message),
    onMessage: callback => {
      electron.on('message', event => {
        const door = event.ports?.[0] ? wrapDoorPort(event.ports[0]) : undefined;
        callback(event.data, door);
      });
    },
  };
}

const electronParent = (process as typeof process & { parentPort?: ElectronParentPort }).parentPort;
if (!electronParent) throw new Error('백엔드는 Lair 앱에서만 시작할 수 있어.');
// Clear again so runners launched outside the main app start engines with the same environment.
dropInheritedAgentEnv();
const directory = process.env.LAIR_NEXT_DATA_DIR;
if (!directory) throw new Error('개발 데이터 경로가 지정되지 않았어.');
// Install shell delegation bypass warning scripts immediately after the service loads settings because they require the saved delegation script list.

const HOST_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
function readTrustedHostContext(): { hostId: string; bootGeneration: number } | undefined {
  const hostId = process.env.LAIR_NEXT_HOST_ID;
  const bootRaw = process.env.LAIR_NEXT_BOOT_GENERATION;
  if (!hostId || !bootRaw) return undefined;
  const bootGeneration = Number(bootRaw);
  if (!HOST_ID.test(hostId) || !Number.isSafeInteger(bootGeneration) || bootGeneration < 1) {
    throw new Error('이 컴퓨터의 신뢰 정보를 확인할 수 없어.');
  }
  return { hostId: hostId.toLowerCase(), bootGeneration };
}

// Hidden PTY requests (in-app agy login) use the same channel to the main process. Intercept and forward events at runner entry.
const parent = adaptParentPort(electronParent);
bindHiddenPty(message => parent.postMessage(message));
// The runner never opens the log directory. logLine forwards text to the main process for redaction, truncation and writing.
setLogForward((_source, text) => parent.postMessage({ kind: 'log', text: text.length > 8000 ? text.slice(0, 8000).replace(/[\uD800-\uDBFF]$/, '') : text }));

// Read the update job ID once and clear it before engine or terminal children inherit it. Accept only UUIDs.
const updateJobEnv = process.env.LAIR_NEXT_UPDATE_JOB;
delete process.env.LAIR_NEXT_UPDATE_JOB;
startupRecord.begin(directory, process.env.LAIR_NEXT_STARTUP_CLOCK, process.env.LAIR_NEXT_APP_VERSION ?? '', Boolean(updateJobEnv));
delete process.env.LAIR_NEXT_STARTUP_CLOCK;
// The runtime subscribes to this port more than once. Take each mark in one subscription of its own.
parent.onMessage(acceptStartupMark);

startBackendRuntime({
  directory,
  port: { postMessage: message => parent.postMessage(message), onMessage: callback => parent.onMessage((data, door) => { if (!acceptHiddenPtyEvent(data)) callback(data, door); }) },
  onShutdown: () => setTimeout(() => process.exit(0), 20),
  readyMeta: { node: process.versions.node, pid: process.pid },
  hostContext: readTrustedHostContext(),
  previewBrowser: true,
  ...(updateJobEnv && UPDATE_JOB_ID.test(updateJobEnv) ? { updateJobId: updateJobEnv } : {}),
}).catch(error => {
  const code = error instanceof WireError ? error.code : undefined;
  electronParent.postMessage({ kind: 'fatal', error: error instanceof Error ? error.message : String(error), i18n: wireOf(error), ...(code ? { code } : {}) });
  process.exitCode = 1;
});
