import type { TaskFrameRelease } from '../../shared/automation-frame';

export function createFrameExchange() {
  let sender: ((message: TaskFrameRelease) => void) | null = null;
  const release = (scheduleId?: string): void => {
    try { sender?.({ kind: 'task-frame-release', ...(scheduleId ? { scheduleId } : {}) }); } catch { /* Channel already disconnected. */ }
  };
  return {
    bind(send: typeof sender): void { if (!send) release(); sender = send; },
    release,
  };
}
export const taskFramesExchange = createFrameExchange();
