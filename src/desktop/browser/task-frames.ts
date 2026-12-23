import type { ClipFramesResult } from '../../shared/clip-frames';
import type { TaskFrameRelease } from '../../shared/automation-frame';
import { answerClipFrames } from '../clip-frames';
import { browserStorage } from '../browser-storage-mode';
import type { TaskHandoff, TaskHandoffClosed, TaskOpResult } from '../../shared/automation-ops';
import { createTaskLeases } from './task-lease';
import { answerTaskOp, cancelTaskOps } from './task-ops';
import { answerNativeCall, isNativeCall, releaseNativeSources } from '../automation/native-source';

const leases = createTaskLeases();

/** Open task tabs by task ID, used only by the read-only view in task-tab-view.ts. */
export const taskLeases = () => leases.all();

export function releaseTaskFrames(scheduleId?: string): void {
  cancelTaskOps(scheduleId);
  leases.release(scheduleId);
  releaseNativeSources(scheduleId);
}

/** Route video frame requests, task tab release and task-op-call. Window, clipboard and shortcut reads need no tab. */
export function answerDesktopFrames(message: unknown, closing: () => boolean,
  post: (result: ClipFramesResult | TaskHandoffClosed | TaskOpResult) => void, log: (line: string) => void, dataDirectory: string): void {
  const input = message as TaskFrameRelease | { kind: 'clip-frames-call' } | { kind: 'task-op-call' } | TaskHandoff;
  if (input.kind === 'clip-frames-call') { answerClipFrames(message, closing, post, log); return; }
  if (input.kind === 'task-op-call' && isNativeCall(message)) {
    void answerNativeCall(message, closing).then(post, () => post({ kind: 'task-op-result', callId: message.callId, ok: false, error: 'failed', sent: false }));
    return;
  }
  if (input.kind === 'task-op-call') { answerTaskOp(message, leases, () => browserStorage(dataDirectory).mode(), closing, post, log); return; }
  if (input.kind === 'task-handoff') {
    if (input.action === 'return' && !closing()) leases.hide(input.scheduleId);
    return;
  }
  if (input.kind === 'task-frame-release') {
    if (input.scheduleId === undefined || typeof input.scheduleId === 'string') releaseTaskFrames(input.scheduleId);
    return;
  }
}
