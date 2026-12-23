import { themeImportName } from '../logic/theme-values.js';
// Preview transfers between computers. Choose a computer, preview and select items, copy, then view results and undo in the same dialog.
// Render backend decisions on status, defaults, available choices and copy names unchanged. Select text only by status, choice and error codes.
// Only desktop windows expose transferPeers, transferStart, transferApply, transferCancel and transferUndo IPC. Skip opening when transferBridge() returns null on web or mobile.
// Folder transfers support destination changes (transferRetarget), .git, subfolder selection for oversized folders, progress (onTransferProgress) and cancellation. transfer-folder.ts renders controls.
import type {
  TransferApplyChoice, TransferChoice, TransferDirection, TransferFlowApply, TransferFlowApplyResult, TransferFlowError, TransferFlowStart, TransferFlowStartResult,
  TransferFlowUndoResult, TransferFolderScan, TransferItemState, TransferPeer, TransferPreview, TransferPreviewItem, TransferSelection,
} from '../shared/requests/transfer.js';
import type { WindowChromeBridge } from '../shared/window-bridge.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/transfer.js';
import { PANE_SETS_MAX } from '../shared/pane-sets-policy.js';
import { keepFocus, pickModal, pickRadioRow, pickSection } from './computer-pick.js';
import { isTopModal, onModalDismiss, openModal } from './modals.js';
import { blockedText, createProgressBox, folderExcluded, folderFileList, folderTargetSection, pickedBytes, tooLargeView } from './transfer-folder.js';
import { createThemeImportCard } from './theme-import-card.js';
import { formatSize, node } from './util.js';

/** Five window-bridge transfer IPC methods used by the UI. All are absent on unsupported clients. */
export type TransferBridge = Required<Pick<WindowChromeBridge, 'transferPeers' | 'transferStart' | 'transferApply' | 'transferCancel' | 'transferUndo'>>;

/** Return all required transfer methods if present, otherwise null on web or mobile. */
export function transferBridge(): TransferBridge | null {
  const bridge = window.lair;
  if (!bridge || !bridge.transferPeers || !bridge.transferStart || !bridge.transferApply || !bridge.transferCancel || !bridge.transferUndo) return null;
  return bridge as TransferBridge;
}

/** Dialog request. Offer one note or all notes when scopeChoice is true and selection contains a single note. */
/** Omit child chat inclusion if hasChildren is false. Include the option when unknown. */
export interface TransferPreviewRequest { direction: TransferDirection; selection: TransferSelection; scopeChoice?: boolean; hasChildren?: boolean }

const STATE_KEYS = {
  new: 'transfer.state.new',
  'same-name': 'transfer.state.same-name',
  received: 'transfer.state.received',
  'received-changed': 'transfer.state.received-changed',
  'here-newer': 'transfer.state.here-newer',
  'here-older': 'transfer.state.here-older',
  identical: 'transfer.state.identical',
  blocked: 'transfer.state.blocked',
} as const satisfies Record<TransferItemState, string>;

const CHOICE_KEYS = {
  create: 'transfer.choice.create',
  copy: 'transfer.choice.copy',
  skip: 'transfer.choice.skip',
  overwrite: 'transfer.choice.overwrite',
  append: 'transfer.choice.append',
} as const satisfies Record<TransferChoice, string>;

const ERROR_KEYS = {
  'peer-outdated': 'transfer.error.peer-outdated',
  'peer-offline': 'transfer.error.peer-offline',
  denied: 'transfer.error.denied',
  'too-large': 'transfer.error.too-large',
  'not-found': 'transfer.error.not-found',
  'undo-blocked': 'transfer.error.undo-blocked',
  failed: 'transfer.error.failed',
} as const satisfies Record<TransferFlowError, string>;

const ITEM_ERROR_KEYS = {
  'missing-file': 'transfer.itemError.missing-file',
  'hash-mismatch': 'transfer.itemError.hash-mismatch',
  limit: 'transfer.itemError.limit',
  'write-failed': 'transfer.itemError.write-failed',
} as const;

const RESULT_COUNT_KEYS = [
  ['create', 'transfer.result.created'],
  ['copy', 'transfer.result.copied'],
  ['skip', 'transfer.result.skipped'],
  ['overwrite', 'transfer.result.overwritten'],
  ['append', 'transfer.result.appended'],
] as const;

type Phase = 'pick' | 'loading' | 'large' | 'preview' | 'applying' | 'result' | 'error';

/** Close the current dialog. Allow only one at a time. */
let closeOpen: (() => void) | null = null;

/** Open only where transfer IPC is available. */
export function openTransferPreview(request: TransferPreviewRequest): void {
  const bridge = transferBridge();
  if (!bridge) return;
  closeOpen?.();

  const { direction } = request;
  const noteId = request.scopeChoice && request.selection.kind === 'notes' && Array.isArray(request.selection.ids) && request.selection.ids.length === 1 ? request.selection.ids[0] : null;
  let allNotes = request.selection.kind === 'notes' && request.selection.ids === 'all';
  let phase: Phase = 'loading';
  let peers: TransferPeer[] = [];
  let computer: string | undefined;
  let flowId: string | null = null;
  let preview: TransferPreview | null = null;
  let fromName = '';
  let toName = '';
  let choices = new Map<string, TransferChoice>();
  let withChildren = request.selection.kind === 'sessions' && !!request.selection.withChildren;
  let projectTarget: string | undefined;
  let boardTarget: string | 'new' | undefined;
  let errorCode: TransferFlowError | null = null;
  let themeApplyFailed = false;
  let applyResult: Extract<TransferFlowApplyResult, { ok: true }>['result'] | null = null;
  let undoState: 'idle' | 'busy' | 'done' = 'idle';
  let undoneCount = 0;
  /** Set and chat counts. Older responses omit these (undefined), so show the overall count instead. */
  let undoneSets: number | undefined;
  let undoneSessions: number | undefined;
  let undoError: TransferFlowError | null = null;
  let closed = false;
  let startSeq = 0;
  // Track source folder, .git, subfolder choices and destination. Store destination only after a change and retain it across restarts.
  const folderSel = request.selection.kind === 'folder' ? request.selection : null;
  let folderGit = folderSel?.git ?? true;
  let folderInclude = folderSel?.include;
  let folderTargetPath: string | undefined;
  let targetDraft = '';
  let retargeting = false;
  let scan: TransferFolderScan | null = null;
  let picked = new Set<string>();
  let applyButton: HTMLButtonElement | null = null;
  let recountButton: HTMLButtonElement | null = null;
  // Show only current flow progress. Until start returns, use the first notification's flow ID. Discard late events from canceled flows.
  const progressBox = createProgressBox();
  const ignoredFlows = new Set<string>();
  let loadingFlow: string | null = null;
  const offProgress = window.lair?.onTransferProgress?.(progress => {
    if (closed || ignoredFlows.has(progress.flowId)) return;
    if (flowId !== null) { if (progress.flowId !== flowId) return; }
    else if (loadingFlow !== null && progress.flowId !== loadingFlow) return;
    else loadingFlow = progress.flowId;
    progressBox.update(progress);
  });

  const titleText = t(direction === 'send' ? 'transfer.title.send' : 'transfer.title.import');
  const { overlay, modal, title, body, buttons } = pickModal('transferPreview', 'tp-modal', 'tp-body', titleText);
  modal.append(title, body, buttons);
  document.body.append(overlay);

  const selection = (): TransferSelection => {
    if (folderSel) return { kind: 'folder', path: folderSel.path, git: folderGit, ...(folderInclude ? { include: folderInclude } : {}) };
    return noteId !== null ? { kind: 'notes', ids: allNotes ? 'all' : [noteId] } : request.selection.kind === 'sessions' ? { ...request.selection, withChildren } : request.selection;
  };
  /** Allow closing during creation or sending since cancellation interrupts upload and removes the package. Block closing during the applying commit phase. */
  const canDismiss = (): boolean => phase !== 'applying';

  const cancelFlow = async (id: string): Promise<void> => {
    ignoredFlows.add(id);
    try { await bridge.transferCancel({ flowId: id }); } catch { /* Already cleaned up or disconnected. The backend cleans up after 24 hours. */ }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    startSeq++;
    document.removeEventListener('keydown', onKey, true);
    offProgress?.();
    if (closeOpen === close) closeOpen = null;
    // Remove the package before results. After results the backend has cleaned up. Cancel even before start returns if progress supplied the flow ID.
    const live = flowId ?? loadingFlow;
    if (live && phase !== 'result') void cancelFlow(live);
    overlay.remove();
    release();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && isTopModal(overlay) && canDismiss()) { event.preventDefault(); event.stopPropagation(); close(); }
  };

  const fail = (code: TransferFlowError) => { errorCode = code; phase = 'error'; paint(); };

  /** Start preview. If closed or scope changed again, discard late responses and remove their packages. */
  const begin = async (): Promise<void> => {
    const seq = ++startSeq;
    phase = 'loading'; errorCode = null; scan = null; retargeting = false; loadingFlow = null; progressBox.update(null); paint();
    let reply: TransferFlowStartResult;
    try {
      reply = await bridge.transferStart({ kind: request.selection.kind, direction, ...(computer ? { computer } : {}), selection: selection(), ...(folderTargetPath ? { target: folderTargetPath } : {}) });
    } catch { reply = { ok: false, error: 'failed' }; }
    if (closed || seq !== startSeq) { if (reply.ok) void cancelFlow(reply.flowId); return; }
    if (!reply.ok) {
      // Oversized folders return only subfolder sizes without a package. Retain previous subfolder selections.
      const found = reply.scan;
      if (reply.error === 'too-large' && found && folderSel) { scan = found; picked = new Set((folderInclude ?? []).filter(path => found.subfolders.some(folder => folder.path === path))); loadingFlow = null; phase = 'large'; paint(); return; }
      fail(reply.error); return;
    }
    flowId = reply.flowId; preview = reply.preview; fromName = reply.fromName; toName = reply.toName;
    choices = new Map(reply.preview.items.map(item => [item.key, item.defaultChoice]));
    boardTarget = reply.preview.boardTargets?.defaultTarget;
    targetDraft = reply.preview.folderTarget?.path ?? '';
    projectTarget = reply.preview.projectTargets?.defaultTarget;
    progressBox.update(null);
    phase = 'preview'; paint();
  };

  /** Cancel and restart when scope, .git or subfolder changes affect package contents. */
  const restart = () => {
    if (flowId) { void cancelFlow(flowId); flowId = null; }
    void begin();
  };

  /** Preview only a destination change. Recheck on the receiving side without resending the package. */
  const retarget = async (): Promise<void> => {
    const current = preview?.folderTarget;
    if (!flowId || !current || retargeting || phase !== 'preview') return;
    const next = targetDraft.trim();
    if (!next || next === current.path) { targetDraft = current.path; paint(); return; }
    const seq = startSeq;
    retargeting = true; paint();
    let reply: TransferFlowStartResult;
    try { reply = window.lair?.transferRetarget ? await window.lair.transferRetarget({ flowId, target: next }) : { ok: false, error: 'failed' }; }
    catch { reply = { ok: false, error: 'failed' }; }
    if (closed || seq !== startSeq) return;
    retargeting = false;
    if (!reply.ok) { fail(reply.error); return; }
    flowId = reply.flowId; preview = reply.preview;
    // Reset selections to new defaults because destination changes affect status.
    choices = new Map(reply.preview.items.map(item => [item.key, item.defaultChoice]));
    folderTargetPath = reply.preview.folderTarget?.path ?? next;
    targetDraft = folderTargetPath;
    paint();
  };

  const toggleGit = (value: boolean) => {
    if (value === folderGit) return;
    folderGit = value;
    restart();
  };

  const recount = () => {
    if (!scan || !picked.size || pickedBytes(scan, picked) > scan.limitBytes) return;
    folderInclude = [...picked];
    restart();
  };

  const supportsKind = (peer: TransferPeer): boolean => peer.supported && peer.kinds.includes(request.selection.kind);

  const startAfterPeers = async (): Promise<void> => {
    if (direction !== 'send') { void begin(); return; }
    try { peers = await bridge.transferPeers(); } catch { if (!closed) fail('failed'); return; }
    if (closed) return;
    if (!peers.length) { fail('peer-offline'); return; }
    if (peers.length === 1) {
      computer = peers[0].computer;
      if (!supportsKind(peers[0])) { fail(peers[0].online ? 'peer-outdated' : 'peer-offline'); return; }
      void begin();
      return;
    }
    computer = peers.find(peer => supportsKind(peer))?.computer;
    phase = 'pick'; paint();
  };

  const rescope = (nextAll: boolean) => {
    if (nextAll === allNotes) return;
    allNotes = nextAll;
    restart();
  };

  /** Block applying while checking destinations, with unapplied input, on destination issues or without items. */
  const applyBlocked = (): boolean => {
    // Allow folder transfers even without items if empty folders need creation.
    if (!preview || (!preview.items.length && !(folderSel && (preview.folders ?? 0) > 0))) return true;
    const target = preview.folderTarget;
    return retargeting || Boolean(target && (target.problem || targetDraft.trim() !== target.path));
  };

  const apply = async (): Promise<void> => {
    const checking = phase === 'error' && themeApplyFailed;
    if (!preview || !flowId || (!checking && (phase !== 'preview' || applyBlocked()))) return;
    const flow = flowId;
    const chosen: TransferApplyChoice[] = preview.items.map(item => ({ key: item.key, choice: choices.get(item.key) ?? item.defaultChoice }));
    progressBox.update(null);
    phase = 'applying'; paint();
    let reply: TransferFlowApplyResult;
    try { reply = await bridge.transferApply({ flowId: flow, choices: chosen, ...(checking ? { checkOnly: true } : {}), ...(preview.kind === 'boards' && boardTarget !== undefined ? { boardTarget } : {}),
      ...((preview.kind === 'sessions' || preview.kind === 'pane-sets') && projectTarget !== undefined ? { projectTarget } : {}) }); }
    catch { reply = { ok: false, error: 'failed' }; }
    if (closed) return;
    if (!reply.ok) {
      themeApplyFailed = preview.kind === 'themes';
      fail(reply.error);
      return;
    }
    themeApplyFailed = false;
    applyResult = reply.result; phase = 'result'; paint();
  };

  const undo = async (): Promise<void> => {
    const undoId = applyResult?.undoId;
    if (!undoId || !flowId || undoState === 'busy') return;
    undoState = 'busy'; undoError = null; paint();
    let reply: TransferFlowUndoResult;
    try { reply = await bridge.transferUndo({ flowId, undoId }); } catch { reply = { ok: false, error: 'failed' }; }
    if (closed) return;
    if (reply.ok) { undoState = 'done'; undoneCount = reply.restored; undoneSets = reply.restoredSets; undoneSessions = reply.restoredSessions; } else { undoState = 'idle'; undoError = reply.error; }
    paint();
  };

  // Rendering

  const note = (text: string, className = 'stc-note') => node('div', className, text);

  const peerSection = (): HTMLElement => {
    const list = node('div', 'stc-computers');
    list.setAttribute('role', 'radiogroup'); list.setAttribute('aria-label', t('transfer.computer'));
    list.append(...peers.map(peer => {
      const row = pickRadioRow({
        group: 'tp-computer', key: peer.computer, label: peer.name, hint: supportsKind(peer) ? undefined : t(peer.online ? 'transfer.outdated' : 'transfer.offline'),
        selected: peer.computer === computer, disabled: !supportsKind(peer), onPick: () => { computer = peer.computer; paint(); },
      });
      if (!supportsKind(peer)) row.classList.add('is-disabled');
      return row;
    }));
    return pickSection(t('transfer.computer'), list);
  };

  const scopeSection = (): HTMLElement => {
    const group = node('div', 'stc-contents');
    group.setAttribute('role', 'radiogroup'); group.setAttribute('aria-label', t('transfer.scope'));
    group.append(
      pickRadioRow({ group: 'tp-scope', key: 'one', label: t('transfer.scope.one'), selected: !allNotes, disabled: false, onPick: () => rescope(false) }),
      pickRadioRow({ group: 'tp-scope', key: 'all', label: t('transfer.scope.all'), selected: allNotes, disabled: false, onPick: () => rescope(true) }),
    );
    return pickSection(t('transfer.scope'), group);
  };

  const boardSection = (targets: NonNullable<TransferPreview['boardTargets']>): HTMLElement => {
    const select = node('select', 'lair-input lair-auto-compact tp-select');
    select.setAttribute('aria-label', t('transfer.board'));
    for (const option of targets.options) select.append(new Option(option.name, option.id));
    select.append(new Option(t('transfer.board.new'), 'new'));
    select.value = boardTarget ?? targets.defaultTarget;
    select.addEventListener('change', () => { boardTarget = select.value; });
    return pickSection(t('transfer.board'), select);
  };

  const projectSection = (targets: NonNullable<TransferPreview['projectTargets']>): HTMLElement => {
    const select = node('select', 'lair-input lair-auto-compact tp-select');
    select.setAttribute('aria-label', t('transfer.project'));
    select.append(new Option(t('transfer.project.none'), 'none'));
    for (const option of targets.options) select.append(new Option(option.name, option.id));
    select.value = projectTarget ?? targets.defaultTarget;
    select.addEventListener('change', () => { projectTarget = select.value; });
    return pickSection(t('transfer.project'), select);
  };

  /** Show MCP fields requiring manual input as server name and field name, explaining that values were omitted. Return null without fields. */
  const needsValueView = (names: string[] | undefined): HTMLElement | null => {
    if (!names?.length) return null;
    const box = node('div', 'tp-excluded');
    box.append(node('div', 'stc-label', t('transfer.needsValue.title')), note(t('transfer.needsValue.note')));
    const list = node('div', 'tp-list');
    for (const name of names) list.append(node('div', 'tp-excluded-line', name));
    box.append(list);
    return box;
  };

  const childrenSection = (): HTMLElement => {
    const label = node('label', 'stc-note');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.checked = withChildren;
    checkbox.addEventListener('change', () => {
      withChildren = checkbox.checked;
      const previous = flowId;
      flowId = null;
      phase = 'loading';
      paint();
      void (async () => {
        if (previous) await cancelFlow(previous);
        if (!closed) await begin();
      })();
    });
    label.append(checkbox, document.createTextNode(t('transfer.sessions.withChildren')));
    return label;
  };

  const itemRow = (item: TransferPreviewItem): HTMLElement => {
    const row = node('div', 'tp-row');
    row.dataset.key = item.key;
    if (item.parentKey) row.classList.add('tp-row-child');
    const main = node('div', 'tp-main');
    if (item.itemKind === 'theme' && item.theme) {
      row.classList.add('tp-row-theme');
      main.append(createThemeImportCard(item.theme, item.title, false, direction === 'import').card);
    } else main.append(node('div', 'tp-title', item.title));
    const meta = node('div', 'tp-meta');
    const isSet = item.itemKind === 'paneSet';
    const bits = [isSet || item.itemKind === 'mcp' ? '' : formatSize(item.bytes), item.cardCount !== undefined ? t('transfer.cards', { n: item.cardCount }) : ''].filter(Boolean);
    if (isSet && item.paneCount !== undefined) bits.push(t('transfer.paneSets.panes', { n: item.paneCount }));
    if (isSet && item.sessionPaneCount !== undefined) bits.push(t('transfer.paneSets.sessionPanes', { n: item.sessionPaneCount }));
    if (item.turnCount !== undefined) bits.push(t('transfer.turns', { n: item.turnCount }));
    if (item.newTurnCount !== undefined) bits.push(t('transfer.newTurns', { n: item.newTurnCount }));
    if (bits.length) meta.append(node('span', 'tp-size', bits.join(' · ')));
    meta.append(node('span', `tp-state tp-state-${item.state}`, t(STATE_KEYS[item.state])));
    main.append(meta);
    if (item.blocked) main.append(node('div', 'tp-blocked', blockedText(item.blocked)));
    if (item.warning === 'command-missing') main.append(node('div', 'stc-note', t('transfer.warning.command-missing')));
    const pick = node('div', 'tp-pick');
    const select = node('select', 'lair-input lair-auto-compact tp-select');
    select.setAttribute('aria-label', t('transfer.choice.aria', { title: item.title }));
    for (const choice of item.choices) select.append(new Option(t(CHOICE_KEYS[choice]), choice));
    select.value = choices.get(item.key) ?? item.defaultChoice;
    select.disabled = !item.choices.some(choice => choice !== 'skip');
    if (item.itemKind === 'session' && select.disabled) meta.append(node('span', 'tp-state', t(item.excluded === 'running' ? 'transfer.sessions.excluded.running' : item.excluded === 'empty' ? 'transfer.sessions.excluded.empty' : 'transfer.sessions.excluded.unknown')));
    if (item.overLimit) meta.append(node('span', 'tp-state', t('transfer.paneSets.overLimit', { max: PANE_SETS_MAX })));
    const copyName = node('div', 'tp-copy-title');
    copyName.dataset.copyName = '';
    const paintCopyName = () => { copyName.textContent = select.value === 'copy' ? t('transfer.copyTitle', { title: item.copyTitle }) : ''; copyName.hidden = select.value !== 'copy'; };
    select.addEventListener('change', () => { choices.set(item.key, select.value as TransferChoice); if (item.itemKind === 'theme') paintThemeNames(row.parentElement); else paintCopyName(); });
    paintCopyName();
    pick.append(select, copyName);
    row.append(main, pick);
    return row;
  };

  function paintThemeNames(list: HTMLElement | null): void {
    if (!list || !preview || !('themeNames' in preview) || !Array.isArray(preview.themeNames)) return;
    const names = [...preview.themeNames] as string[];
    const rows = list.querySelectorAll<HTMLElement>('[data-copy-name]');
    for (const [index, item] of preview.items.entries()) {
      const label = rows[index];
      if (!label) continue;
      const choice = choices.get(item.key) ?? item.defaultChoice;
      label.hidden = choice === 'skip';
      if (choice === 'skip') continue;
      const title = themeImportName(item.title, names);
      names.push(title);
      label.textContent = t('transfer.copyTitle', { title });
    }
  }

  /** Preview destination, .git, file rows with bulk actions and omissions. While typing update only the apply button state. */
  const folderPreview = (shown: TransferPreview, target: NonNullable<TransferPreview['folderTarget']>): HTMLElement[] => {
    const view: HTMLElement[] = [];
    view.push(...folderTargetSection({
      target, draft: targetDraft, git: folderGit, busy: retargeting,
      onDraft: value => { targetDraft = value; if (applyButton) applyButton.disabled = applyBlocked(); },
      onApply: () => { void retarget(); },
      onGit: toggleGit,
    }));
    if (retargeting) return view;
    const list = folderFileList(shown.items, choices, { state: state => t(STATE_KEYS[state]), choice: choice => t(CHOICE_KEYS[choice]) });
    const bulk = node('div', 'tp-bulk');
    if (list.selectable('overwrite') > 0) bulk.append(button(t('transfer.folder.bulkOverwrite'), 'btn-ghost', () => list.setAll('overwrite')));
    if (list.selectable('skip') > 0) bulk.append(button(t('transfer.folder.bulkSkip'), 'btn-ghost', () => list.setAll('skip')));
    const section: HTMLElement[] = bulk.childElementCount ? [bulk, list.element] : [list.element];
    if (!list.element.childElementCount) section.push(note(t('transfer.empty')));
    view.push(pickSection(t('transfer.folder.files'), ...section));
    const excluded = folderExcluded(shown.excluded);
    if (excluded) view.push(excluded);
    return view;
  };

  const resultView = (): HTMLElement[] => {
    if (!applyResult) return [];
    const done = applyResult;
    const names = new Map((preview?.items ?? []).map(item => [item.key, item.title]));
    const view: HTMLElement[] = [node('div', 'stc-label', t('transfer.result.title'))];
    const counts = node('div', 'tp-counts');
    for (const [choice, key] of RESULT_COUNT_KEYS) counts.append(node('span', 'tp-count', t(key, { n: done.counts[choice] ?? 0 })));
    view.push(counts);
    if (preview?.kind === 'themes') {
      for (const item of done.items) {
        if ('name' in item && typeof item.name === 'string') view.push(note(t('transfer.themes.savedName', { name: item.name })));
      }
    }
    const failed = done.items.filter(item => item.errorCode);
    if (failed.length) {
      const lines = node('div', 'tp-failed');
      lines.append(node('div', 'stc-label', t('transfer.result.failedHead')));
      for (const item of failed) lines.append(node('div', 'lair-inline-error', t('transfer.result.failedLine', { title: names.get(item.key) ?? item.key, reason: t(ITEM_ERROR_KEYS[item.errorCode!]) })));
      view.push(lines);
    }
    const values = needsValueView(preview?.needsValue);
    if (values) view.push(values);
    if (undoState === 'done') view.push(note(preview?.kind === 'pane-sets' && undoneSets !== undefined && undoneSessions !== undefined ? t('transfer.undone.paneSets', { sets: undoneSets, sessions: undoneSessions }) : t(preview?.kind === 'sessions' ? 'transfer.undone.sessions' : preview?.kind === 'pane-sets' ? 'transfer.undone.items' : 'transfer.undone', { n: undoneCount })));
    if (undoError) { const line = node('p', 'lair-inline-error', t(ERROR_KEYS[undoError])); line.setAttribute('role', 'alert'); view.push(line); }
    return view;
  };

  const button = (label: string, className: string, run: () => void, disabled = false): HTMLButtonElement => {
    const element = node('button', `btn ${className}`, label);
    element.type = 'button'; element.disabled = disabled;
    element.addEventListener('click', run);
    return element;
  };

  const paint = () => {
    if (closed) return;
    keepFocus(body, () => {
      const view: HTMLElement[] = [];
      if (phase === 'pick') view.push(peerSection());
      else if (phase === 'loading') { view.push(note(t('transfer.loading'))); if (folderSel) view.push(progressBox.element); }
      else if (phase === 'large' && scan) view.push(...tooLargeView(scan, picked, () => { if (recountButton && scan) recountButton.disabled = !picked.size || pickedBytes(scan, picked) > scan.limitBytes; }));
      else if (phase === 'error' && errorCode) { const line = node('p', 'lair-inline-error', t(themeApplyFailed ? 'transfer.themes.resultUnknown' : ERROR_KEYS[errorCode])); line.setAttribute('role', 'alert'); view.push(line); }
      else if (preview) {
        view.push(node('div', 'tp-direction', t('transfer.direction', { from: fromName, to: toName })));
        if (phase === 'applying') { view.push(note(t('transfer.applying')), note(t('transfer.applying.locked'))); if (folderSel) view.push(progressBox.element); }
        else if (phase === 'result') view.push(...resultView());
        else if (folderSel && preview.folderTarget) view.push(...folderPreview(preview, preview.folderTarget));
        else {
          if (noteId !== null) view.push(scopeSection());
          if (preview.kind === 'sessions' && request.hasChildren !== false) view.push(childrenSection());
          if (preview.projectTargets && preview.items.some(item => item.itemKind === 'session')) view.push(projectSection(preview.projectTargets));
          if (preview.untrusted && preview.items.some(item => item.itemKind === 'session' && item.choices.some(choice => choice !== 'skip'))) view.push(note(t('transfer.untrusted')));
          if (preview.boardTargets) view.push(boardSection(preview.boardTargets));
          const list = node('div', 'tp-list');
          list.setAttribute('role', 'group'); list.setAttribute('aria-label', t('transfer.items.aria'));
          if (preview.kind === 'themes') view.push(note(t('transfer.themes.inactive')));
          if (preview.items.length) list.append(...preview.items.map(itemRow)); else list.append(note(t('transfer.empty')));
          if (preview.kind === 'themes') paintThemeNames(list);
          view.push(pickSection(t('transfer.items'), list));
          if (preview.kind === 'skills' || preview.kind === 'mcp') { const excluded = folderExcluded(preview.excluded); if (excluded) view.push(excluded); }
          const values = needsValueView(preview.needsValue);
          if (values) view.push(values);
        }
      }
      body.replaceChildren(...view);
    });
    const cancelLabel = commonText('common.cancel');
    if (phase === 'pick') buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close), button(t('transfer.next'), 'btn-primary', () => { void begin(); }, !computer));
    else if (phase === 'large' && scan) {
      recountButton = button(t('transfer.large.recount'), 'btn-primary', recount, !picked.size || pickedBytes(scan, picked) > scan.limitBytes);
      buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close), recountButton);
    } else if (phase === 'preview') {
      applyButton = button(t('transfer.apply'), 'btn-primary', () => { void apply(); }, applyBlocked());
      buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close), applyButton);
    } else if (phase === 'result') {
      const list: HTMLButtonElement[] = [];
      if (applyResult?.undoId && undoState !== 'done') list.push(button(t(undoState === 'busy' ? 'transfer.undoing' : 'transfer.undo'), 'btn-ghost', () => { void undo(); }, undoState === 'busy'));
      list.push(button(t('transfer.close'), 'btn-primary', close));
      buttons.replaceChildren(...list);
    } else if (phase === 'error') {
      const list = [button(t('transfer.close'), 'btn-ghost', close)];
      // Offer retry only for connection or transient errors. Retrying cannot fix old versions, excessive size or missing items.
      if (themeApplyFailed) {
        list.push(button(t('transfer.themes.newCopy'), 'btn-ghost', () => {
          if (flowId) void cancelFlow(flowId);
          flowId = null;
          themeApplyFailed = false;
          void startAfterPeers();
        }));
        list.push(button(t('transfer.themes.checkResult'), 'btn-primary', () => { void apply(); }));
      } else if (errorCode === 'peer-offline' || errorCode === 'failed') list.push(button(t('transfer.retry'), 'btn-primary', () => { void startAfterPeers(); }));
      buttons.replaceChildren(...list);
    } else buttons.replaceChildren(button(cancelLabel, 'btn-ghost', close, !canDismiss()));
  };

  let downOnOverlay = false;
  overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
  overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay && canDismiss()) close(); downOnOverlay = false; });
  document.addEventListener('keydown', onKey, true);
  closeOpen = close;
  paint();
  const release = openModal(overlay, modal, modal.querySelector<HTMLElement>('button'));
  onModalDismiss(overlay, () => { if (canDismiss()) close(); });
  void startAfterPeers().catch(() => { if (!closed) fail('failed'); });
}
