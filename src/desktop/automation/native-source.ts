import { createHash } from 'node:crypto';
import { app, clipboard, desktopCapturer, globalShortcut, systemPreferences } from 'electron';
import { TASK_NATIVE_LIMITS, type TaskNativeOp, type TaskNativeRelease, type TaskOpCall, type TaskOpResult } from '../../shared/automation-ops';

type State = { signature: string; value?: string; seq: number; consumed: number; accelerator?: string };
const states = new Map<string, State>();
const hotkeys = new Map<string, { owner: string; subscribers: Set<State> }>();
let sequence = 0;
let listening = false;
const quit = (): void => releaseNativeSources();
const str = (v: unknown, max: number): boolean => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Validate tabless backend task-op-call reads. Malformed requests return false for rejection by tab operation checks. */
export function isNativeCall(call: unknown): call is (TaskOpCall & { op: TaskNativeOp }) | TaskNativeRelease {
  const value = call as Partial<TaskOpCall> | null;
  const op = value?.op as Partial<Record<string, unknown>> | undefined;
  if (!value || typeof value.callId !== 'string' || typeof value.scheduleId !== 'string' || typeof value.deadline !== 'number' || !op || typeof op !== 'object') return false;
  switch (op.op) {
    case 'windows': return str(op.titleIncludes, TASK_NATIVE_LIMITS.titleIncludes);
    case 'clipboard': return op.includes === undefined || str(op.includes, TASK_NATIVE_LIMITS.includes);
    case 'hotkey': return str(op.accelerator, TASK_NATIVE_LIMITS.accelerator);
    case 'native-release': return true;
    default: return false;
  }
}

function releaseHotkey(state: State): void {
  const accelerator = state.accelerator;
  if (!accelerator) return;
  const watchers = hotkeys.get(accelerator)?.subscribers;
  if (!watchers?.delete(state) || watchers.size) return;
  hotkeys.delete(accelerator);
  globalShortcut.unregister(accelerator);
}

export function releaseNativeSources(scheduleId?: string): void {
  for (const [key, state] of states) {
    if (scheduleId !== undefined && !key.startsWith(scheduleId + '\0')) continue;
    releaseHotkey(state);
    states.delete(key);
  }
  if (!states.size && listening) {
    app.removeListener('will-quit', quit);
    listening = false;
  }
}

/** Track prior window, clipboard and shortcut reads per task for tabless task-op-call operations. */
export async function answerNativeCall(call: (TaskOpCall & { op: TaskNativeOp }) | TaskNativeRelease, closing: () => boolean): Promise<TaskOpResult> {
  const result: TaskOpResult = { kind: 'task-op-result', callId: call.callId, ok: true, sent: false };
  if (call.op.op === 'native-release') {
    releaseNativeSources(call.scheduleId);
    return result;
  }
  if (closing()) return { ...result, ok: false, error: 'closing' };
  if (!Number.isFinite(call.deadline) || Date.now() >= call.deadline) return { ...result, ok: false, error: 'timeout' };
  const watch = call.op;
  // Keep one state per task and operation type. On condition changes release prior state, including registered shortcuts, before replacing it.
  const key = `${call.scheduleId}\0${watch.op}`;
  const signature = JSON.stringify(watch);
  let state = states.get(key);
  if (!state || state.signature !== signature) {
    if (state) releaseHotkey(state);
    state = { signature, seq: 0, consumed: 0 };
    states.set(key, state);
    if (!listening) { app.on('will-quit', quit); listening = true; }
  }
  const current = state;
  try {
    if (watch.op === 'hotkey') {
      if (!current.accelerator) {
        const owner = call.scheduleId.replace(/^dry-run:[0-9a-f-]{36}:/, '');
        let registration = hotkeys.get(watch.accelerator);
        if (registration && registration.owner !== owner) return { ...result, ok: false, error: 'register-failed' };
        if (!registration) {
          const subscribers = new Set<State>();
          const pressed = (): void => {
            sequence += 1;
            for (const watcher of subscribers) watcher.seq = sequence;
          };
          let registered = false;
          try { registered = globalShortcut.register(watch.accelerator, pressed); } catch { /* Report a common registration error. */ }
          if (!registered) return { ...result, ok: false, error: 'register-failed' };
          registration = { owner, subscribers };
          hotkeys.set(watch.accelerator, registration);
        }
        registration.subscribers.add(current);
        current.accelerator = watch.accelerator;
      }
      const pressed = current.seq > current.consumed;
      current.consumed = current.seq;
      result.value = { url: '', pressed };
    } else if (watch.op === 'clipboard') {
      const value = await clipboard.readText();
      if (states.get(key) !== current || closing()) return { ...result, ok: false, error: 'closing' };
      if (Date.now() >= call.deadline) return { ...result, ok: false, error: 'timeout' };
      const changed = current.value !== undefined && current.value !== value;
      current.value = value;
      const matched = Boolean(value) && (!watch.includes || value.includes(watch.includes));
      result.value = { url: '', changed, ...(matched ? { text: value.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') } : {}) };
    } else if (watch.op === 'windows') {
      if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') return { ...result, ok: false, error: 'permission' };
      const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
      if (states.get(key) !== current || closing()) return { ...result, ok: false, error: 'closing' };
      if (Date.now() >= call.deadline) return { ...result, ok: false, error: 'timeout' };
      if (!windows.length) return { ...result, ok: false, error: 'permission' };
      const title = watch.titleIncludes.toLowerCase();
      const matches = windows.filter(item => item.name.toLowerCase().includes(title)).sort((a, b) => a.id.localeCompare(b.id));
      // Send only the hash to keep each poll payload constant in size.
      const fingerprint = createHash('sha256').update(JSON.stringify(matches.map(item => [item.id, item.name]))).digest('hex');
      result.value = { url: '', fingerprint, ...(matches.length ? { text: matches.map(item => item.name).join('\n').slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') } : {}) };
    } else return { ...result, ok: false, error: 'failed' };
    return result;
  } catch {
    return { ...result, ok: false, error: watch.op === 'windows' ? 'permission' : 'failed' };
  }
}
