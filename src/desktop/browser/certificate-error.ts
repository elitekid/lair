export interface CertificateErrorDeps {
  isLocal: (url: string) => boolean;
  allowed: (origin: string) => boolean;
  askLocal: () => void;
  rejectRemote: () => void;
  log: (line: string) => void;
}

// Defer preview tab certificate-error callbacks until the next tick and invoke once. Immediate callbacks during app event forwarding
// release SSLErrorHandler and crash the main process in Electron 45.7.0.
export function onCertificateError(event: { preventDefault(): void }, url: string, callback: (allow: boolean) => void, deps: CertificateErrorDeps): void {
  event.preventDefault();
  const answer = (allow: boolean): void => {
    setImmediate(() => {
      try {
        callback(allow);
      } catch (cause) {
        deps.log(`인증서 오류 콜백 실패 · ${(cause as Error)?.message ?? cause}`);
      }
    });
  };
  let origin = '';
  try { origin = new URL(url).origin; } catch { /* Reject unreadable URLs. */ }
  if (origin && deps.isLocal(url)) {
    if (deps.allowed(origin)) { answer(true); return; }
    answer(false);
    deps.askLocal();
    return;
  }
  answer(false);
  deps.rejectRemote();
}
