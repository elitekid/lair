import { processes } from '../backend/process-native';
import type { CaptureNative } from '../backend/process-native-capture';
import { clipChars, offsetOf, pageOf } from '../backend/requests/ai-result';
import { BOARD_CLIP_MAX_MS, BOARD_CLIP_MIN_MS } from '../shared/board-video';
import type { BoardCard, BoardScreenCaptureKind, BoardSummary, BoardWindowList, ScreenCapturePermission } from '../shared/contracts';
import { t } from '../shared/i18n/desktop';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { isId } from '../logic/board-changes';
import type { ShownArea } from './browser/shown-area';
import type { BoardRecording, RecordingStatus, RecordSaveResult } from './board-recording';
import { isWayland, type CaptureOverlay } from './capture-overlay';
import { listCaptureDisplays, previewTargets, resolveCaptureTarget } from './capture-target';

// Implement app.capture-state, board-list-windows, board-capture-screen, board-record, board-record-stop,
// board-record-retry, board-record-cancel and board-open-capture-permission using existing host main process capture and recording functions.
// Add no state, subscriptions or timers. Reject starts without screen recording permission. Users grant access in system settings.
// Use localized WireError keys and branch on codes.

interface CaptureAiDependencies {
  /** Throw during app shutdown. */
  guard(): void;
  /** List board summaries to check existence. */
  listBoards(): Promise<BoardSummary[]>;
  previewAreas(projectKey: string): ShownArea[];
  overlay: Pick<CaptureOverlay, 'captureScreen' | 'listWindows' | 'permissionState' | 'openPermission'>;
  recording: Pick<BoardRecording, 'start' | 'stopAndWait' | 'retry' | 'cancel' | 'active' | 'saving' | 'retryWaiting' | 'status' | 'ownedBy'>;
}

export interface CaptureAiActions {
  /** Throw unless request.kind matches a supported action above. */
  /** `projectKey` resolves the calling conversation's project; only that project's previews are listed. */
  run(request: Record<string, unknown>, projectKey: () => Promise<string>): Promise<unknown>;
}

/** Map start failure codes to refusal message keys. */
const BLOCKED: Record<'permission' | 'busy' | 'unsupported' | 'limit', WireText> = {
  permission: wire('wireRemote.app.capturePermission'),
  busy: wire('wireRemote.app.captureBusy'),
  unsupported: wire('wireRemote.app.captureUnsupported'),
  limit: wire('wireRemote.app.captureLimit'),
};

const native = (): CaptureNative => processes() as unknown as CaptureNative;

/** Recording summary target: kind, source ID and global DIP bounds of the region, display or window. */
function recordingTarget(status: RecordingStatus): unknown {
  const { bounds } = status.target;
  const region = status.region;
  const area = region && native().capRecordArea([bounds.x, bounds.y, bounds.width, bounds.height, region.x, region.y, region.w, region.h]);
  return {
    kind: status.kind,
    sourceId: status.target.sourceId,
    bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    ...(area ? { area: { x: area[0]!, y: area[1]!, width: area[2]!, height: area[3]! } } : {}),
  };
}

export function createCaptureAiActions(deps: CaptureAiDependencies): CaptureAiActions {
  /** Read only. Refuse denied or restricted starts without requesting sources to trigger a prompt. */
  const assertPermission = (): void => {
    const status: ScreenCapturePermission = deps.overlay.permissionState();
    if (native().capPermissionRefused(status)) throw new WireError(BLOCKED.permission);
  };

  const boardOf = async (value: unknown): Promise<string> => {
    if (!isId(value) || !(await deps.listBoards()).some(item => item.id === value)) throw new WireError(wire('wireRemote.app.captureBoardInvalid'));
    return value;
  };

  const cardId = (card: BoardCard): string => card.id;

  /** Convert failed starts and cancellations to errors after the caller filters successes. */
  const refusal = (result: { status: 'cancelled' } | { status: 'blocked'; reason: keyof typeof BLOCKED } | { status: 'too-short' }): WireError => {
    if (result.status === 'blocked') return new WireError(BLOCKED[result.reason]);
    if (result.status === 'too-short') return new WireError(wire('wireRemote.app.captureTooShort', { seconds: BOARD_CLIP_MIN_MS / 1000 }));
    return new WireError(wire('wireRemote.app.captureCancelled'));
  };

  /** Local AI actions ignore recordings started by remote targets. */
  const mine = (): boolean => deps.recording.ownedBy('local');

  const state = (projectKey: string) => {
    const recording = mine() ? deps.recording.status() : null;
    return {
      displays: listCaptureDisplays(),
      previews: previewTargets(deps.previewAreas(projectKey)),
      permission: deps.overlay.permissionState(),
      systemPicker: isWayland(),
      recording: recording ? { boardId: recording.boardId, startedAt: recording.startedAt, target: recordingTarget(recording) } : null,
      saveRetryNeeded: mine() && deps.recording.retryWaiting(),
    };
  };

  /** List IDs and names without thumbnails. Reject blocked screen recording access before querying sources. */
  const listWindows = async (forRecord: unknown, offset: unknown) => {
    assertPermission();
    const list: BoardWindowList = await deps.overlay.listWindows(forRecord === true, false);
    if (list.picker !== 'list') return { picker: 'system' as const };
    const { items, ...page } = pageOf(list.windows.map(item => ({ id: item.id, name: clipChars(item.name, 200) })), offsetOf(offset));
    return { picker: 'list' as const, windows: items, ...page };
  };

  const capture = async (request: Record<string, unknown>) => {
    assertPermission();
    const boardId = await boardOf(request.boardId);
    const resolved = await resolveCaptureTarget(request.target);
    // Capture the visible screen including Lair windows, as in manual capture.
    const result = await deps.overlay.captureScreen(boardId, resolved.kind, resolved.sourceId, resolved.preset);
    if (result.status === 'added') return { added: true, cardId: cardId(result.card) };
    throw refusal(result);
  };

  /** Return when the recording bar opens and receives its first frame. board-record-stop awaits saving. */
  const record = async (request: Record<string, unknown>) => {
    assertPermission();
    const boardId = await boardOf(request.boardId);
    if (deps.recording.active() || deps.recording.saving()) throw new WireError(BLOCKED.busy);
    const resolved = await resolveCaptureTarget(request.target);
    const kind: BoardScreenCaptureKind = resolved.kind;
    const started = await deps.recording.start(boardId, kind, resolved.sourceId, resolved.preset);
    if (started.status === 'started') return { started: true, boardId, maxSeconds: BOARD_CLIP_MAX_MS / 1000 };
    // Handle blocked or canceled starts. Treat unexpected added results before start as cancellation.
    throw refusal(started.status === 'blocked' || started.status === 'too-short' ? started : { status: 'cancelled' });
  };

  /** Convert save results into replies. Report failed saves as retryable outcomes. */
  const saved = (result: RecordSaveResult) => {
    if (result.status === 'added') return { added: true, cardId: cardId(result.card), durationMs: result.card.clip?.durationMs ?? 0 };
    if (result.status === 'retry-needed') return { added: false, outcome: 'failed', retryNeeded: true, retryWith: 'app.board-record-retry' };
    throw refusal(result);
  };

  const recordStop = async () => {
    const result = mine() ? await deps.recording.stopAndWait() : null;
    if (result === null) throw new WireError(wire('wireRemote.app.captureNotRecording'));
    return saved(result);
  };

  const recordRetry = async () => {
    const result = mine() ? await deps.recording.retry() : null;
    if (result === null) throw new WireError(wire('wireRemote.app.captureNothingToRetry'));
    return saved(result);
  };

  const recordCancel = () => {
    // Cancel active recording or discard pending retries to release the lock. Reject cancellation during saving.
    const refused = native().capCancelCheck(mine(), deps.recording.active(), deps.recording.saving(), deps.recording.retryWaiting());
    if (refused === 1) throw new WireError(wire('wireRemote.app.captureNothingToCancel'));
    if (refused === 2) throw new WireError(wire('wireRemote.app.captureSavingNoCancel'));
    deps.recording.cancel();
    return { cancelled: true };
  };

  /** Open settings only on macOS. Users grant permission themselves. */
  const openPermission = async () => {
    await deps.overlay.openPermission();
    return { opened: process.platform === 'darwin' };
  };

  return {
    run: async (request, projectKey) => {
      deps.guard();
      switch (request.kind) {
        case 'capture-state': return state(await projectKey());
        case 'board-list-windows': return listWindows(request.forRecord, request.offset);
        case 'board-record-retry': return recordRetry();
        case 'board-capture-screen': return capture(request);
        case 'board-record': return record(request);
        case 'board-record-stop': return recordStop();
        case 'board-record-cancel': return recordCancel();
        case 'board-open-capture-permission': return openPermission();
        default: throw new Error(t('desktop.screen.untrusted'));
      }
    },
  };
}
