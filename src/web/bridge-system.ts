/** Web bridge helpers for host restart, history backup, restore and import, app updates and dictation. */
import type { LairImportPreview, LairImportResult, RecordsBackup, RecordsPhase, RemoteBlocker, RemoteResolve, SpeechStatus, UpdateStatus } from '../shared/contracts';
import { SPEECH_MAX_PCM_BYTES, type SpeechChange, type SpeechResult } from '../shared/speech-types';
import { backupMessage, importNothingDetail, importQuestion, importResultDetail, restoreQuestion, type BackupInspection } from '../desktop/records-text';
import { t as remoteText } from '../shared/i18n/desktop-remote';
import { t } from '../shared/i18n/web';
import { isWireText } from '../shared/i18n/wire';
import { WEB_CONTRACT } from '../remote/shared';
import { confirmDialog, toast } from '../renderer/modals';
import { localizeCallError, WsCallError } from './ws-client';
import { base64urlEncode, fetchFreshCsrf, webFetch, WebUiError } from './util';

type Call = (channel: string, args: unknown[], override?: { mutate: boolean; long?: boolean; beforeSend?: () => void }) => Promise<unknown>;

export interface SystemDeps {
  call: Call;
  /** Host ID for the pending restore key, empty if unknown. */
  hostId(): string;
  hostName(): string;
  /** Host capabilities from the handshake, or null while unknown. */
  features(): string[] | null;
}

export type RecordAction = { kind: 'backup'; path: string } | { kind: 'restore'; path: string } | { kind: 'import'; folder: string; uploads?: string | null };
export type UpdateAction = { action: 'status' | 'check' | 'download' | 'cancel' | 'auto' | 'folder' | 'apply'; on?: boolean };

const DAY_MS = 86_400_000;

/** One blocker description using the same translation keys as blockerLine in src/desktop/guest-mode.ts. */
function blockerLine(item: RemoteBlocker): string {
  switch (item.kind) {
    case 'active-work': return remoteText('desktopRemote.mode.blockActiveWork', { count: item.count });
    case 'storage-error': return remoteText('desktopRemote.mode.blockStorageError', { message: item.message });
    case 'copy-saving': return remoteText('desktopRemote.mode.blockCopySaving');
    case 'send-pending': return remoteText('desktopRemote.mode.blockSendPending');
    case 'busy-terminals': {
      const names = [...new Set(item.items.map(entry => entry.program).filter(Boolean))].slice(0, 3).join(', ');
      return remoteText('desktopRemote.mode.blockBusyTerminals', { count: item.items.length, names: names || remoteText('desktopRemote.mode.blockProgram') });
    }
    case 'unsaved': return remoteText('desktopRemote.mode.blockUnsaved', { names: item.items.map(entry => entry.name).slice(0, 5).join(', ') });
    case 'temporary': return remoteText('desktopRemote.mode.blockTemporary', { count: item.count });
  }
}

/** Show a notice with only OK by hiding Cancel in the confirmation dialog. Esc and outside clicks still dismiss it. */
async function notice(title: string, body: string): Promise<void> {
  const shown = confirmDialog({ title, body, confirmLabel: remoteText('desktopRemote.mode.ok') });
  document.querySelector<HTMLElement>('.modal-overlay[data-confirm] .modal-cancel')?.style.setProperty('display', 'none');
  await shown;
}

/** Convert a host rejection into a call error, accepting { error: { message, code, detail, i18n } } or a flat { message, code }. */
function dictationError(body: unknown): unknown {
  const root = (body ?? {}) as { error?: unknown; message?: unknown; code?: unknown; detail?: unknown; i18n?: unknown };
  const source = (root.error && typeof root.error === 'object' ? root.error : root) as { message?: unknown; code?: unknown; detail?: unknown; i18n?: unknown };
  if (typeof source.message !== 'string' || !source.message) return new WebUiError(t('web.speech.requestFailed'));
  return localizeCallError(new WsCallError(source.message, typeof source.code === 'string' ? source.code : 'rejected', source.detail, true, isWireText(source.i18n) ? source.i18n : undefined));
}

export function createSystemBridge(deps: SystemDeps) {
  const { call } = deps;

  // ── Handle blockers like resolveBlockers and withBlockers in src/desktop/guest-mode.ts.
  /** Ask whether to override a blocker and return the response to send. Return null if impossible or canceled. Rethrow unrelated errors. */
  const resolveBlockers = async (what: 'restart' | 'restore', error: unknown, resolve: RemoteResolve): Promise<RemoteResolve | null> => {
    const refusal = error as { code?: unknown; detail?: { blockers?: unknown } } | null;
    const blockers = refusal?.detail?.blockers;
    if (refusal?.code !== 'pc-blocked' || !Array.isArray(blockers)) throw error;
    const list = blockers as RemoteBlocker[];
    const detail = list.map(blockerLine).join('\n');
    if (!list.every(item => item.kind === 'busy-terminals' || item.kind === 'unsaved' || item.kind === 'temporary')) {
      await notice(what === 'restart' ? remoteText('desktopRemote.mode.cannotRestart') : remoteText('desktopRemote.mode.cannotRestore'), detail);
      return null;
    }
    const proceed = await confirmDialog({ title: what === 'restart' ? remoteText('desktopRemote.mode.handOverRestart') : remoteText('desktopRemote.mode.handOverRestore'), body: detail,
      confirmLabel: remoteText('desktopRemote.mode.handOverContinue'), cancelLabel: remoteText('desktopRemote.mode.back'), defaultCancel: true });
    if (!proceed) return null;
    return { ...resolve, ...(list.some(item => item.kind === 'busy-terminals') ? { closeTerminals: true } : {}),
      ...(list.some(item => item.kind === 'unsaved') ? { discardUnsaved: true } : {}),
      ...(list.some(item => item.kind === 'temporary') ? { endTemporary: true } : {}) };
  };
  /** Retry through blockers. Return { value } on success or null on cancellation or an unresolvable blocker. */
  const withBlockers = async (what: 'restart' | 'restore', run: (resolve: RemoteResolve) => Promise<unknown>): Promise<{ value: unknown } | null> => {
    let resolve: RemoteResolve = {};
    for (;;) {
      try { return { value: await run(resolve) }; }
      catch (error) {
        const next = await resolveBlockers(what, error, resolve);
        if (!next) return null;
        resolve = next;
      }
    }
  };
  /** Track the last restart toast to avoid duplicates from a web restart request and its host event. */
  let restartNoticeAt = 0;
  // The event may precede the response. Suppress the second toast within 10s in either order.
  const restartNotice = () => { if (Date.now() - restartNoticeAt < 10_000) return; restartNoticeAt = Date.now(); toast(t('web.restart.started'), 8000); };
  /** Host remote:restarting event. */
  const hostRestarting = restartNotice;

  /** Restart Lair on the host and let normal web reconnection take over. */
  async function restart(): Promise<void> {
    const done = await withBlockers('restart', resolve => call('remote:restart', [{ resolve }], { mutate: true }));
    if (done) restartNotice();
  }

  // ── History backup, restore and import. The UI selects folders via remote:browse and remote:pick.
  const waitKey = () => `lair-web-restore-wait:${deps.hostId()}`;
  const readWait = (): { id: string; askedAt: number } | null => {
    try {
      const value = JSON.parse(localStorage.getItem(waitKey()) ?? 'null') as { id?: unknown; askedAt?: unknown } | null;
      return value && typeof value.id === 'string' && typeof value.askedAt === 'number' ? { id: value.id, askedAt: value.askedAt } : null;
    } catch { return null; }
  };
  const writeWait = (id: string): void => { try { localStorage.setItem(waitKey(), JSON.stringify({ id, askedAt: Date.now() })); } catch { /* Storage blocked. */ } };
  /** Clear only the matching ID to preserve any newer pending restore. */
  const clearWait = (id: string): void => { try { if (readWait()?.id === id) localStorage.removeItem(waitKey()); } catch { /* Storage blocked. */ } };

  /** Throw the reason if an older host lacks the feature. Before hello, send while support is still unknown. */
  const needFeature = (name: 'backup' | 'restore'): void => {
    const features = deps.features();
    if (features && !features.includes(name)) throw new WebUiError(t('web.unsupported.records'));
  };

  // Report progress to the UI while waiting without a dialog.
  const recordsListeners = new Set<(phase: RecordsPhase) => void>();
  const emitRecords = (phase: RecordsPhase): void => { for (const listener of [...recordsListeners]) listener(phase); };
  /** Allow one history operation at a time, holding the lock through confirmation and result dialogs. */
  let recordsRunning = false;
  /** Restore request ID, set only while the request is in flight. */
  let restoreRunning: string | null = null;
  /** Resolves when the current history operation ends so a result dialog after reconnect can wait for it. */
  let flowDone: Promise<void> = Promise.resolve();
  let endFlow: (() => void) | null = null;
  /** The original operation holds the lock until its matching restore result dialog closes. */
  let restoreNotice: Promise<unknown> | null = null;
  /** Report one dialog-free wait. Start when work calls open, excluding confirmation. End progress without ending the operation. */
  const recordsWait = async <T>(kind: RecordsPhase['kind'], step: 'inspect' | 'run', work: (open: () => void) => Promise<T>): Promise<T> => {
    let opened = false;
    const open = (): void => {
      if (opened) return;
      opened = true;
      emitRecords({ kind, step, active: true });
    };
    try { return await work(open); }
    finally { if (opened) emitRecords({ kind, step: null, active: true }); }
  };

  async function records(value: RecordAction): Promise<unknown> {
    const kind = value.kind;
    if (kind !== 'backup' && kind !== 'restore' && kind !== 'import') throw new WebUiError(t('web.unsupported.action'));
    // Wait for the prior operation so a restore result taking the lock during import folder selection cannot drop the second request. The UI lock prevents duplicate starts.
    while (recordsRunning) await flowDone;
    recordsRunning = true;
    flowDone = new Promise<void>(done => { endFlow = done; });
    emitRecords({ kind, step: null, active: true });
    try {
      if (value.kind === 'backup') {
        needFeature('backup');
        const result = await recordsWait('backup', 'run', open => call('remote:backup', [{ path: value.path }], { mutate: true, long: true, beforeSend: open })) as RecordsBackup;
        const text = backupMessage(result);
        await notice(text.message, text.detail);
        return null;
      }
      if (value.kind === 'restore') {
        needFeature('restore');
        const { backup, currentSessions } = await recordsWait('restore', 'inspect', open => { open(); return call('remote:restore-inspect', [{ path: value.path }], { mutate: false, long: true }); }) as { backup: BackupInspection; currentSessions: number };
        const proceed = await confirmDialog({ title: remoteText('desktopRemote.mode.restoreTitle'), body: restoreQuestion(backup, currentSessions),
          confirmLabel: remoteText('desktopRemote.mode.restoreAndRestart'), cancelLabel: remoteText('desktopRemote.mode.cancel'), defaultCancel: true, danger: true });
        if (!proceed) return null;
        // Query the restore result after the host restarts and reconnects. Persist before dispatch to survive a lost response or reopened tab.
        const restoreId = crypto.randomUUID();
        writeWait(restoreId);
        let started = false;
        try {
          // Start progress on each dispatch, excluding blocker prompts.
          started = Boolean(await withBlockers('restore', resolve => recordsWait('restore', 'run', open => {
            restoreRunning = restoreId;
            return call('remote:restore', [{ path: value.path, confirmed: true, resolve, restoreId }], { mutate: true, long: true, beforeSend: open });
          })));
        }
        catch (error) {
          // Keep waiting after an unknown outcome or disconnect because the host may have restored successfully.
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== 'unknown' && code !== 'disconnected' && code !== 'timeout') clearWait(restoreId);
          throw error;
        } finally {
          if (restoreRunning === restoreId) restoreRunning = null;
        }
        if (started) restartNotice();
        else clearWait(restoreId);
        return null;
      }
      needFeature('backup');
      const uploads = typeof value.uploads === 'string' ? value.uploads : undefined;
      const preview = await recordsWait('import', 'inspect', open => { open(); return call('remote:import-inspect', [{ folder: value.folder, ...(uploads ? { uploads } : {}) }], { mutate: false, long: true }); }) as LairImportPreview;
      if (!preview.fresh) { await notice(remoteText('desktopRemote.mode.nothingToImport'), importNothingDetail(preview)); return null; }
      // Actual attachments live in Lair's data/uploads. As in remote windows, prompt for that folder and call again after selection.
      // The two-button dialog uses Cancel to continue with names only. The final confirmation immediately afterward allows canceling the import.
      if (preview.attachments.total && !('uploads' in value)) {
        const pick = await confirmDialog({ title: remoteText('desktopRemote.mode.attachmentsFound', { count: preview.attachments.total }), body: remoteText('desktopRemote.mode.attachmentsDetail'),
          confirmLabel: remoteText('desktopRemote.mode.pickUploads'), cancelLabel: remoteText('desktopRemote.mode.keepNamesOnly') });
        if (pick) return { needUploads: true };
      }
      const proceed = await confirmDialog({ title: remoteText('desktopRemote.mode.importConfirm', { count: preview.fresh }), body: importQuestion(preview),
        confirmLabel: remoteText('desktopRemote.mode.importButton'), cancelLabel: remoteText('desktopRemote.mode.cancel') });
      if (!proceed) return null;
      const result = await recordsWait('import', 'run', open => call('remote:import-run', [{ folder: value.folder, ...(uploads ? { uploads } : {}), confirmed: true }], { mutate: true, long: true, beforeSend: open })) as LairImportResult;
      await notice(remoteText('desktopRemote.mode.imported', { count: result.imported }), importResultDetail(result));
      return null;
    } finally {
      // Keep the operation locked until the matching restore result dialog closes.
      if (restoreNotice) await restoreNotice.catch(() => undefined);
      recordsRunning = false;
      emitRecords({ kind, step: null, active: false });
      const end = endFlow;
      endFlow = null;
      end?.();
    }
  }

  /** On each connection or reconnection, query any pending restore, report only its matching result and clear it. */
  let checking = false;
  async function checkRestore(): Promise<void> {
    if (checking) return;
    const wait = readWait();
    if (!wait) return;
    // Forget pending restores older than the host's 24-hour result retention period.
    if (Date.now() - wait.askedAt > DAY_MS) { clearWait(wait.id); return; }
    checking = true;
    try {
      const result = await call('remote:last-restore', [], { mutate: false }).catch(() => null) as { ok: boolean; message: string; at: string; id?: string } | null;
      // Match only this restore. For older hosts without IDs, compare timestamps allowing five minutes of clock skew.
      if (!result || (typeof result.id === 'string' ? result.id !== wait.id : Date.parse(result.at) < wait.askedAt - 300_000)) return;
      clearWait(wait.id);
      const shown = (): Promise<void> => notice(result.ok ? remoteText('desktopRemote.mode.restored') : remoteText('desktopRemote.mode.restoreFailed'), result.message);
      // ws-client.ts keeps mutation promises alive across disconnects. If the original request still holds the lock, its finally waits for this dialog.
      if (restoreRunning === wait.id) {
        emitRecords({ kind: 'restore', step: null, active: true });
        restoreNotice = shown();
        try { await restoreNotice; } finally { restoreNotice = null; }
        return;
      }
      // Wait for any other history operation to finish, then take the lock and open the result dialog.
      while (recordsRunning) await flowDone;
      recordsRunning = true;
      flowDone = new Promise<void>(done => { endFlow = done; });
      emitRecords({ kind: 'restore', step: null, active: true });
      try { await shown(); }
      finally {
        recordsRunning = false;
        emitRecords({ kind: 'restore', step: null, active: false });
        const end = endFlow;
        endFlow = null;
        end?.();
      }
    } finally { checking = false; }
  }

  // ── Host app updates
  async function update(request: UpdateAction): Promise<unknown> {
    if (request.action === 'apply') {
      const done = await withBlockers('restart', resolve => call('remote:update-apply', [{ resolve }], { mutate: true, long: true }));
      if (done) restartNotice();
      return null;
    }
    const { action, on } = request;
    return call('remote:update', [{ action, ...(on === undefined ? {} : { on }) }], { mutate: action !== 'status', long: action === 'check' || action === 'download' }) as Promise<UpdateStatus | { path: string }>;
  }

  // ── Dictation. The browser captures microphone audio and the host always handles models and transcription.
  /** Why dictation is unavailable for this browser and host, or null if available. */
  const speechBlock = (): string | null => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return t('web.speech.insecure');
    const features = deps.features();
    return features && !features.includes('dictation') ? t('web.unsupported.speech') : null;
  };
  const runnerOf = (host: SpeechStatus): NonNullable<SpeechStatus['runner']> => ({
    choice: 'host', where: 'host', hostName: deps.hostName(), ready: host.available && host.state === 'ready',
    hostState: !host.available ? 'unavailable' : host.state,
  });
  async function speechStatus(): Promise<SpeechStatus> {
    const blocked = speechBlock();
    // Return a known reason for unavailability even if the host fails to respond.
    const host = await call('remote:speech', [{ kind: 'status' }], { mutate: false }).catch(error => { if (blocked) return null; throw error; }) as SpeechStatus | null;
    const base: SpeechStatus = host ?? { available: false, state: 'missing', path: '', bytes: 0, received: 0, language: 'auto', model: 'whisper-turbo', models: [], tidy: true, words: [] };
    if (blocked) return { ...base, available: false, unavailable: blocked, runner: { ...runnerOf(base), ready: false } };
    return { ...base, runner: runnerOf(base) };
  }
  /** Apply a speech change on the host and return the updated state. */
  async function speechChange(request: SpeechChange): Promise<SpeechStatus> {
    await call('remote:speech', [request], { mutate: true });
    return speechStatus();
  }
  async function speechPrepare(): Promise<void> {
    await call('remote:speech', [{ kind: 'prepare' }], { mutate: false, long: true });
  }
  async function speechSetRunner(choice: 'auto' | 'this' | 'host'): Promise<SpeechStatus> {
    if (choice === 'this') throw Object.assign(new WebUiError(t('web.speech.hostOnly')), { reasonKey: 'web.speech.hostOnly' });
    return speechStatus();
  }
  /** Send one 16 kHz mono 16-bit PCM chunk for host transcription via POST /lair/web/dictation with the same CSRF handling as uploads. */
  async function speechTranscribe(pcm: ArrayBuffer, prompt: string, onPartial?: (text: string) => void): Promise<SpeechResult> {
    if (!(pcm instanceof ArrayBuffer) || !pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > SPEECH_MAX_PCM_BYTES) throw new WebUiError(t('web.speech.requestFailed'));
    const csrf = await fetchFreshCsrf();
    const response = await webFetch('/lair/web/dictation', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-lair-web': WEB_CONTRACT, 'x-lair-web-csrf': csrf, 'content-type': 'application/octet-stream', 'lair-prompt': base64urlEncode(typeof prompt === 'string' ? prompt.slice(-2000).replace(/^[\uDC00-\uDFFF]/, '') : ''),
        ...(typeof onPartial === 'function' ? { 'lair-partial': '1' } : {}) },
      body: pcm,
      signal: AbortSignal.timeout(70_000),
    });
    // Stream partial results as NDJSON. Older hosts ignore the header and return plain JSON handled below.
    if (typeof onPartial === 'function' && response.ok && (response.headers.get('content-type') ?? '').includes('ndjson') && response.body) {
      let final: SpeechResult | null = null;
      const readLine = (line: string): void => {
        if (!line.trim()) return;
        let item: { partial?: unknown; final?: unknown; text?: unknown; raw?: unknown; ms?: unknown; error?: unknown };
        try { item = JSON.parse(line); } catch { return; }
        if (item.error) throw dictationError(item);
        if (item.final === true) final = { text: typeof item.text === 'string' ? item.text : '', ms: Number(item.ms) || 0, ...(typeof item.raw === 'string' ? { raw: item.raw } : {}) };
        else if (typeof item.partial === 'string') { try { onPartial(item.partial); } catch { /* UI callback failures must not interrupt dictation. */ } }
      };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) { readLine(buffered.slice(0, end)); buffered = buffered.slice(end + 1); }
        }
        readLine(buffered + decoder.decode());
      } catch (error) { void reader.cancel().catch(() => undefined); throw error; }
      const result = final as SpeechResult | null;
      if (!result) throw new WebUiError(t('web.speech.requestFailed'));
      return result;
    }
    const body = await response.json().catch(() => null) as { text?: unknown; raw?: unknown; ms?: unknown } | null;
    if (!response.ok) throw dictationError(body);
    if (typeof body?.text !== 'string') throw new WebUiError(t('web.speech.requestFailed'));
    return { text: body.text, ms: Number(body.ms) || 0, ...(typeof body.raw === 'string' ? { raw: body.raw } : {}) };
  }

  /** Reloading discards the web operation, so there is no current state to deliver at registration. */
  const onRecordsPhase = (listener: (phase: RecordsPhase) => void): (() => void) => {
    recordsListeners.add(listener);
    return () => { recordsListeners.delete(listener); };
  };

  return { restart, hostRestarting, records, checkRestore, onRecordsPhase, update, speechStatus, speechChange, speechPrepare, speechSetRunner, speechTranscribe };
}

export type SystemBridge = ReturnType<typeof createSystemBridge>;
