// Forward sleep and wake events to the backend for processing.
import { powerMonitor } from 'electron';

export interface PowerEventsDeps {
  flushDrafts(): void;
  /** Resolve the active backend on each event to follow restarts. */
  backend(): { postMessage(message: unknown): void } | undefined;
  backendFailure(): unknown;
  backendClosing(): boolean;
  log(line: string): void;
}

/** Use powerMonitor only after app readiness. Return an unsubscribe function. */
export function forwardPowerEvents(deps: PowerEventsDeps): () => void {
  const send = (state: 'suspend' | 'resume'): void => {
    const running = deps.backend();
    if (!running || deps.backendFailure() || deps.backendClosing()) return;
    try { running.postMessage({ kind: 'power', state, at: Date.now() }); }
    catch { deps.log(/* i18n-keep: main process log line */ `전원 사건(${state})을 실행부에 보내지 못했어.`); }
  };
  const onSuspend = (): void => {
    deps.flushDrafts();
    send('suspend');
  };
  const onResume = (): void => send('resume');
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('resume', onResume);
  return () => {
    powerMonitor.removeListener('suspend', onSuspend);
    powerMonitor.removeListener('resume', onResume);
  };
}
