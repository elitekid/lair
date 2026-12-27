// Conversation grid and welcome screen follow the established chat, session pane and welcome view DOM structure
// (.pane-grid > nested .pane-split > .pane-host + .pane-divider, with one shared composer outside).
// Show pane headers even in single-pane mode, moving conversation titles and engine indicators here from the title bar.
// Render the split tree from pane-tree.ts. Move existing pane elements to preserve scroll and input state.
import { ENGINE_LABELS, type EngineId, type PreviewTab } from '../shared/contracts.js';
import { engineDisplayName } from './engine-label.js';
import { engineIdOf } from './engine-label.js';
import { turnDisplay } from '../logic/narration.js';
import { revealScrolling } from './reply-reveal.js';
import { wireTurnPark } from './turn-park.js';
import { BOTTOM_GAP, compactionRow, ensureTurnShown, leftBottom, renderMessages, restoreTurnAnchor, runningTurn, showRecent } from './chat.js';
import { wireChatFolds } from './chat-folds.js';
import { renderRestartTail } from './restart-tail.js';
import { sweepReplySummaries } from './reply-summary.js';
import { applySentRoom, measureSentRoom, releaseSentPin, restoreSentPin, restoreSentWait, scrollSentPin, sentPinHeld, syncSentPinTop, type SentRoomMeasure } from './sent-pin.js';
import { ensureDelegationTicker } from './delegation.js';
import { refreshProgress, tickProgress } from './work-delegation-line.js';
import { renderSubStrip } from './sub-session-strip.js';
import { budgetClockNeeded, renderBudgetBar } from './budget-bar.js';
import { createLogToggle, hasLogContent, liveLabel, syncLogToggle } from './activity.js';
import { answerDetail } from './answer-detail.js';
import { asyncQuestionWaiting } from './async-question.js';
import { asyncQuestionStatusText, paintWorkLine } from './work-status.js';
import { fillExample, focusComposer, promptRaw, setupPending, syncComposer, temporaryLine, temporaryLineTitle } from './composer.js';
import { holdHandHeight } from './composer-resize.js';
import { multiGesturing, multiHandleGesture } from './multi-send.js';
import { syncPaneWait } from './pane-wait.js';
import { localGuideOpen } from './first-run.js';
import { startGateClosed } from './start-gate.js';
import { openStartBoard } from './start-view.js';
import { GUEST_FEATURE_SESSION_PROJECT } from '../remote/shared.js';
import { hostSupports } from './host-features.js';
import { renderQueueBars } from './queue.js';
import { renderSuggestions } from './result-card.js';
import { icon, stampIcons, syncIconsIn } from './icon-render.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { isRowWorking } from './session-working.js';
import { toast } from './modals.js';
import { syncTargetBackgrounds } from './theme-targets.js';
import { trackPaneMaterials } from './work-materials.js';
import { rememberGridBox } from './pane-move.js';
import { resetSessionDropCache, wirePaneSessionDrop } from './pane-session-drop.js';
import { bindGridRebuild, endPaneGestures, paneDivider, paneGestureActive, refreshSwapTarget, wireTitleDrag } from './pane-drag.js';
import {
  dividerPx, narrowHint, nextSoloPaneId, normalizeSoloPaneId, paneBasisCalc, resolveDisplayTree,
} from './pane-tree.js';
import {
  createLeaf, leaves, treeRequiredHeight, treeRequiredWidth,
  type TreeNode,
} from '../logic/pane-layout-tree.js';
import {
  allPanes, app, peekPane, isFocusedPane, clearMultiPanes, closePane, executionBlock, focusPane, focusedPane, isNoFolderPathShape, listedSessions, newChoice, paneSession, paneVisible, runningCompaction, scheduleRender,
  endingNow, paneDest, paneLockNotice, temporaryEnding, setPaneDestPath, setPaneDestTarget, setPaneDestNoFolder, setNewChatProjectPath, splitPane, splitVertically, bindGridReset, bindNewChatPeek, bindTerminalPeek, bindShellPeek, setSoloPane, setDisplayWidth, resizeAutoLayout, markDisplayReset, applyDisplayFit, setTurnWindow, type Pane, type PaneScrollMemory,
} from './state.js';
import { openNewPeek, openSetPeek, openShellPeek, type PeekMode } from './set-peek.js';
import { openProjectPanel, projectFolder } from './project-panel.js';
import { endTemporary } from './temporary-end.js';
import { focusTerminal, mountTerminal, restartTerminal, terminalStatusText, terminalTitle } from './terminal.js';
import { sendSelectionToChat } from './terminal-chat.js';
import { folderDestProblem, generalChat, inScope, insideFolder, scopeShape, trustFolder, whereHtml, withFoldersTip } from './projects.js';
import { chatFolderChoice, chatFolderRoot, chatFolderWhere, openWorktreeWindow, placeKey, placeRow, worktreeWhere } from './worktree-ui.js';
import { openContextMenuFor, type MenuItem } from './context-menu.js';
import { keyOf } from './keys.js';
import { openPaneSplitPicker } from './pane-split-picker.js';
import { closeStartMenu, sameStartRow, startTrigger } from './new-chat-row.js';
import { escapeHtml, formatElapsed, messageJumpAt, messageOf, node } from './util.js';
import { browserTabFor, browserUse, detectedUrl, dismissDetected, observeTab, openDetected } from './browser-panel.js';
import { stopBrowserAgent } from './browser-agent-bar.js';
import { removeBrowserMini, syncBrowserMini } from './browser-mini.js';
import { chooseKnownFolder } from './project-folder-picker.js';
import { revealSetting } from './settings-view.js';
import { inputBlockReason, inputOpen, onInputOpenChange, } from './view-only.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { tagOfSession, paintPaneColor } from './conversation-color.js';
import { t as startText } from '../shared/i18n/start.js';
import { canNav, onNavChange, requestNav, type NavDir } from './session-history.js';
import { wireSessionHistoryInput } from './session-history-input.js';
import type { ArchiveProblem } from '../shared/requests/archive.js';

/** Reasons shown in place of the requests of an archived conversation that cannot be read. */
const ARCHIVE_PROBLEM_TEXT = { 'folder-missing': 'panes.wait.archiveFolder', damaged: 'panes.wait.archiveDamaged' } as const satisfies Record<ArchiveProblem, string>;

/** Write only changed values. Repeated identical writes on every streaming render trigger mutation records and observers. */
function setIf<K extends 'disabled' | 'title', T extends Record<K, unknown>>(target: T, key: K, value: T[K]) {
  if (target[key] !== value) target[key] = value;
}
/** Update text-only elements only on change. Always rewrite unless the sole child is a text node, even for matching placeholder text. */
function setText(target: HTMLElement, text: string) {
  const only = target.childNodes.length === 1 && target.firstChild!.nodeType === Node.TEXT_NODE;
  if (text === '' ? target.childNodes.length !== 0 : !(only && target.textContent === text)) target.textContent = text;
}
function setAria(target: Element, name: string, value: string) {
  if (target.getAttribute(name) !== value) target.setAttribute(name, value);
}

async function chooseNewChatFolder(pane?: Pane) {
  if (app.backendUnavailable || app.creating) return;
  try {
    const dest = pane?.showingNew ? paneDest(pane) : undefined;
    // No folder means no selected path by default. Without a pane, check whether the new conversation default path is empty.
    const noFolderNow = dest ? dest.noFolder === true : !app.newChat.projectPath;
    const currentPath = noFolderNow ? undefined : dest?.path || app.newChat.projectPath || undefined;
    const picked = await chooseKnownFolder('new-chat', { heading: panesText('panes.folder.chooseHeading'), workspaceRow: true, currentPath, noFolderRow: true, noFolderCurrent: noFolderNow });
    if (!picked) return;
    if (picked.noFolder) {
      if (pane?.showingNew) setPaneDestNoFolder(pane); else setNewChatProjectPath('');
      scheduleRender();
      return;
    }
    // Registered project rows assign new conversations to that project. App working folder rows use that path without membership. Both are already trusted.
    if (picked.known) {
      if (pane?.showingNew) setPaneDestTarget(pane, { path: picked.path, ...(picked.projectId ? { projectId: picked.projectId } : {}) });
      else setNewChatProjectPath(picked.path);
      scheduleRender();
      return;
    }
    // Outside the app working folder and registered projects, first ask whether to trust and register the folder as a project.
    // Change only this pane's destination, preserving project membership. Without a pane change only the new conversation default path.
    if (await trustFolder(picked.path)) { if (pane?.showingNew) setPaneDestPath(pane, picked.path); else setNewChatProjectPath(picked.path); scheduleRender(); }
  } catch (reason) { toast(panesText('panes.folder.chooseFailed', { reason: messageOf(reason) })); }
}

/** Working folder for starting a conversation, using the existing welcome banner style for this new concept. */
function folderBanner(pane?: Pane): HTMLElement {
  const workspace = app.snapshot?.workspace;
  const block = executionBlock();
  if (!workspace?.path || block) {
    const banner = node('div', 'welcome-banner lair-folder-banner danger');
    // Separate text and button groups as in the folder row.
    const warnWhere = node('span', 'lair-folder-where');
    warnWhere.insertAdjacentHTML('beforeend', `<span class="wb-icon">${icon('warning', undefined, 'ic-inline')}</span>`);
    warnWhere.append(node('span', 'lair-folder-problem lair-folder-warn', block || panesText('panes.folder.setFirst')));
    const warnActions = node('span', 'lair-folder-actions');
    banner.append(warnWhere, warnActions);
    // Before onboarding finishes, handle missing, restart-required or problematic working folders in step two. Remote windows skip host onboarding
    // and go to settings.
    const guide = localGuideOpen(app.snapshot) && !app.backendUnavailable
      && Boolean(!workspace?.path || workspace.restartRequired || workspace.problem);
    const open = node('button', 'lair-banner-action', guide ? panesText('panes.folder.openGuide') : panesText('panes.folder.openSettings'));
    open.type = 'button';
    open.addEventListener('click', () => {
      if (!guide) { revealSetting({ page: 'workspace', row: 'row-workspace' }); return; }
      openStartBoard();
    });
    warnActions.append(open);
    return banner;
  }
  // Panes opened from folders show folder name and actual path. Those opened from projects show project membership.
  const banner = node('div', 'lair-folder-banner lair-start-row');
  const dest = pane?.showingNew ? paneDest(pane) : undefined;
  const destFolder = dest?.folderId ? app.snapshot?.folders.find(item => item.id === dest.folderId) : undefined;
  // Hide membership on older hosts that omit projectId from creation requests and create unaffiliated conversations.
  const destProject = dest?.projectId && hostSupports(GUEST_FEATURE_SESSION_PROJECT) ? app.snapshot?.projects.find(item => item.id === dest.projectId) : undefined;
  const problem = dest?.folderId ? folderDestProblem({ folderId: dest.folderId, path: dest.path }) : '';
  const path = dest?.path || app.newChat.projectPath || workspace.path;
  // Place working folder and location text buttons styled like the composer model button alongside project membership. Wrap as needed.
  const line = node('div', 'lair-start-line');
  banner.append(line);
  // Offer project folder reset to members working elsewhere. For nonmembers offer app folder reset outside it or for organizational folder destinations. Older hosts lack destination membership.
  // Default to no folder unless opened from a project or folder. Without a pane check whether the new conversation default path is empty.
  const noFolder = destProject ? false : dest ? dest.noFolder === true : !app.newChat.projectPath;
  const offHome = destProject ? path !== destProject.path : dest ? !dest.noFolder : Boolean(app.newChat.projectPath);
  const resetLabel = destProject ? panesText('panes.folder.resetProject') : panesText('panes.folder.resetNone');
  // Combine location into the working folder button for panes using the app working root without a project.
  const folded = !destProject && !noFolder && chatFolderRoot(path) ? chatFolderChoice(path, Boolean(problem)) : null;
  line.append(startTrigger({
    name: panesText('panes.folder.label'),
    value: noFolder ? panesText('panes.folder.none') : destFolder?.name || folded?.value || path.split(/[\\/]/).filter(Boolean).pop() || path,
    title: noFolder ? '' : folded?.title ?? path,
    menuTitle: noFolder ? panesText('panes.folder.label') : path,
    disabled: app.creating || app.backendUnavailable,
    stamp: noFolder ? 'none' : `${offHome ? resetLabel : ''}${folded?.stamp ?? ''}`,
    // Build menu items on click.
    items: () => {
      const items: MenuItem[] = [...(folded?.items() ?? []), {
        label: noFolder ? panesText('panes.folder.chooseFolder') : panesText('panes.folder.choose'),
        ...(noFolder ? {} : { hint: panesText('panes.folder.changeTip') }),
        disabled: inputOpen() ? undefined : inputBlockReason(),
        run: () => { if (!inputOpen()) return; void chooseNewChatFolder(pane); },
      }];
      if (offHome && !noFolder) items.push({ label: resetLabel, run: () => { if (pane?.showingNew) setPaneDestPath(pane, ''); else setNewChatProjectPath(''); scheduleRender(); } });
      return items;
    },
  }));
  // Offer a new worktree for Git repositories and an isolated copy for other selected folders.
  const place = folded || noFolder ? null : placeRow(path, app.creating || app.backendUnavailable || Boolean(problem));
  if (place) line.append(place.trigger);
  // Show project membership (memory, delegation policy, materials) as a separate label because the working folder (engine rules and file operations) may differ.
  if (destProject) {
    const project = node('span', 'lair-folder-project');
    project.title = panesText('panes.folder.projectTip');
    project.append(node('span', 'lair-folder-label', panesText('panes.folder.projectLabel')), node('b', '', destProject.name));
    line.append(project);
  }
  if (place?.note) banner.append(place.note);
  if (problem) {
    banner.classList.add('danger');
    banner.append(node('span', 'lair-folder-problem', problem));
  }
  // When working outside the assigned project folder, explain the distinction in one line.
  if (destProject && !insideFolder(path, destProject.path)) banner.append(node('span', 'lair-folder-note', panesText('panes.folder.outsideNote', { name: destProject.name })));
  return banner;
}

/** If the setup board was closed unfinished, show pending setup and a resume action on the welcome screen. */
function setupBanner(): HTMLElement {
  const banner = node('div', 'welcome-banner lair-folder-banner lair-setup-banner');
  banner.insertAdjacentHTML('beforeend', `<span class="wb-icon">${icon('info', undefined, 'ic-inline')}</span>`);
  banner.append(document.createTextNode(` ${startText('start.board.banner')} `));
  const open = node('button', 'lair-banner-action', panesText('panes.setup.resume'));
  open.type = 'button';
  open.addEventListener('click', () => openStartBoard());
  banner.append(open);
  return banner;
}

/** Two example buttons and a hint. Clicking fills and focuses the composer without sending. Disable when text exists via composer.ts syncExamples. */
function welcomeExamples(): HTMLElement {
  const box = node('div', 'welcome-examples');
  const row = node('div', 'welcome-example-row');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', panesText('panes.example.group'));
  const note = node('p', 'sr-only', panesText('panes.example.note'));
  note.id = 'welcome-example-note';
  const empty = !promptRaw().trim();
  for (const [label, text] of [[panesText('panes.example.plan'), panesText('panes.example.planText')], [panesText('panes.example.doc'), panesText('panes.example.docText')]]) {
    const button = node('button', 'welcome-example', label);
    button.type = 'button';
    button.disabled = !empty || !inputOpen();
    button.title = panesText('panes.example.note');
    button.setAttribute('aria-describedby', note.id);
    button.addEventListener('click', () => { fillExample(text); });
    row.append(button);
  }
  box.append(row, note);
  return box;
}

function welcomeScreen(): HTMLElement {
  const screen = node('div', 'welcome-screen is-revealed');
  // Go straight to the composer without time-based greetings, large wordmark, invitation or empty conversation message.
  screen.classList.add('is-compose-first');
  // Count only the selected project's conversations when applicable. Show examples only when there are none.
  const sessions = listedSessions().filter(inScope);
  // While the startup screen is visible, including the board and preparation stages, omit the resume row and working folder prerequisite row
  // including its onboarding button. Remote windows omit host onboarding.
  const starting = startGateClosed();
  if (app.snapshot && localGuideOpen(app.snapshot) && !starting) screen.append(setupBanner());
  // Existing styles reveal welcome elements by ID alongside the welcome screen. Assign those IDs only here.
  // Pane rows lack the reveal wrapper and would remain transparent. Multiple new chat panes would also duplicate IDs.
  const folder = folderBanner(app.panes[0]);
  folder.id = 'welcome-banner';
  // After deferring setup, the pending row above the composer already explains the issue. Omit the duplicate warning linking to settings.
  if (!((starting || setupPending()) && folder.classList.contains('danger'))) screen.append(folder);
  // With the resume card and today footer removed, the bottom stays empty regardless of history. Use is-compose-first throughout.
  if (app.snapshot && !sessions.length) screen.append(welcomeExamples());
  return screen;
}

// Share one module-level bottom-follow ResizeObserver. Interleaving reads and writes per pane would force layout once per pane per notification.
type FollowOwner = { pane: Pane; scroller: HTMLElement; syncFab: (gap: number) => void };
const followByTarget = new Map<Element, FollowOwner>();
let followObserver: ResizeObserver | undefined;
/** Delay opening on single chip clicks to distinguish double clicks, matching the Windows and macOS default interval of 500 ms. */
const WHERE_OPEN_DELAY_MS = 500;

function watchBottomFollow(pane: Pane, scroller: HTMLElement, targets: HTMLElement[], syncFab: (gap: number) => void): () => void {
  followObserver ??= new ResizeObserver(entries => {
    const seen = new Set<FollowOwner>();
    const pinned = new Set<FollowOwner>();
    for (const entry of entries) {
      const owner = followByTarget.get(entry.target);
      // Skip pin and spacer recalculation for panes detached from the set or awaiting restoration.
      if (!owner?.scroller.isConnected || revealing.has(owner.pane.id)) continue;
      // In panes with an active sent question pin or residual spacer, shrink the spacer as replies grow regardless of follow mode (sent-pin.ts).
      if (owner.pane.sentPin?.known === null) pinned.add(owner);
      else if (owner.pane.follow && !revealScrolling(owner.scroller)) seen.add(owner); // Skip panes scrolling smoothly during text streaming.
    }
    // Finish scrollHeight and spacer reads for all panes first, then write spacers and scrollTop, then read followTop after all writes.
    const owners = [...seen];
    const heights = owners.map(owner => owner.scroller.scrollHeight);
    const pins = [...pinned];
    const rooms = pins.map(owner => measureSentRoom(owner.pane, owner.scroller));
    owners.forEach((owner, index) => { owner.scroller.scrollTop = heights[index]; });
    // For following panes, set the bottom using measured height minus old spacer plus new spacer without rereading scrollHeight.
    const followed = [...owners];
    // Write all spacers first without DOM reads, then write scrollTop in a separate pass to avoid alternating writes and reads.
    const tops = pins.map((owner, index) => {
      const room = rooms[index];
      return room ? applySentRoom(owner.pane, room) : null;
    });
    pins.forEach((owner, index) => {
      const room = rooms[index];
      if (!room) return;
      // While pinned, scroll to the pinned bubble. Follow is off then, keeping the branches separate.
      const top = tops[index];
      if (top !== null) owner.scroller.scrollTop = top;
      if (owner.pane.follow) { owner.scroller.scrollTop = room.height - room.before + room.room; followed.push(owner); }
      owner.syncFab(room.gap);
    });
    for (const owner of followed) owner.pane.followTop = owner.scroller.scrollTop;
  });
  const owner: FollowOwner = { pane, scroller, syncFab };
  for (const target of targets) {
    followByTarget.set(target, owner);
    followObserver.observe(target);
  }
  // Stop observing on pane removal via pane.dispose.
  return () => {
    for (const target of targets) {
      followByTarget.delete(target);
      followObserver?.unobserve(target);
    }
  };
}

// Pane header navigation buttons scale with pane count. Batch enabled state updates only on change notifications. CSS handles focus visibility without rerendering.
const navButtons = new Set<HTMLButtonElement>();
let stopNavWatch: (() => void) | null = null;

function refreshNavButtons() {
  const back = !canNav('back');
  const forward = !canNav('forward');
  for (const button of navButtons) setIf(button, 'disabled', button.dataset.paneAction === 'session-back' ? back : forward);
}

function trackNavButton(button: HTMLButtonElement): () => void {
  navButtons.add(button);
  stopNavWatch ??= onNavChange(refreshNavButtons);
  refreshNavButtons();
  // Remove buttons with their pane and unsubscribe after the last button is gone.
  return () => {
    navButtons.delete(button);
    if (!navButtons.size) { stopNavWatch?.(); stopNavWatch = null; }
  };
}

const navLabel = (dir: NavDir) => panesText(dir === 'back' ? 'sessionNav.back' : 'sessionNav.forward');

/** Menu for alternative opening options in empty panes. app.ts connects new-open-menu.ts to avoid circular imports from pane code. */
let openMoreMenu: ((anchor: HTMLElement, pane: Pane) => void) | null = null;
export function setPaneOpenMore(open: (anchor: HTMLElement, pane: Pane) => void) { openMoreMenu = open; }

export function tryPeek(sessionId: string, mode: PeekMode, keepOnBlur = false): boolean {
  return openSetPeek(sessionId, mode, paneHost, forgetPaneView, keepOnBlur);
}

function paneHost(pane: Pane): HTMLElement {
  if (pane.host) return pane.host;
  const host = node('div', 'pane-host');
  host.dataset.paneId = pane.id;
  // Track icon set revision so syncIconsIn in renderPanes refreshes only this pane on reattachment if icons changed while detached.
  stampIcons(host);
  host.dataset.engine = 'codex';
  host.innerHTML = `
      <div class="pane-bar" data-role="pane-bar">
        <span class="pane-drag-grip" data-role="pane-drag-grip" aria-hidden="true" title="${panesText('panes.host.dragGrip')}"></span>
        <span class="pane-engine-badge" data-role="pane-engine-badge" title="${panesText('panes.host.engine', { engine: ENGINE_LABELS.codex })}" aria-label="${panesText('panes.host.engine', { engine: ENGINE_LABELS.codex })}">
          <span class="pane-engine-mark" aria-hidden="true"></span>
          <span class="pane-engine-term hidden" aria-hidden="true">&gt;_</span>
          <span class="pane-engine-name">Codex</span>
        </span>
        <span class="pane-title" data-role="pane-title"></span>
        <span class="pane-where hidden" data-role="pane-where"></span>
        <span class="pane-bar-spacer" aria-hidden="true"></span>
        <span class="pane-status hidden" data-role="pane-status"></span>
        <span class="pane-open-browser hidden" data-role="pane-open-browser">
          <button type="button" class="pane-open-browser-go" data-browser-action="open" title="${panesText('panes.host.openBrowserTip')}">${panesText('panes.host.openBrowser')}</button>
          <button type="button" class="pane-open-browser-close" data-browser-action="dismiss" title="${commonText('common.close')}" aria-label="${panesText('panes.host.dismissBrowser')}">${icon('x', 12)}</button>
        </span>
        <span class="pane-bar-actions" data-role="pane-actions"></span>
      </div>
      <div class="pane-subs hidden" data-role="pane-subs"></div>
      <div class="pane-budget hidden" data-role="pane-budget"></div>
      <div class="pane-deleg hidden" data-role="pane-deleg"></div>
      <div class="pane-temporary hidden" data-role="pane-temporary" role="note"></div>
      <div class="pane-placeholder hidden" data-role="pane-placeholder">
        <div class="pane-placeholder-inner">
          <span class="pane-placeholder-text">${panesText('panes.host.placeholder')}</span>
          <div class="pane-placeholder-actions">
            <button type="button" class="pane-open-more" data-role="pane-open-more" aria-haspopup="menu" title="${panesText('panes.host.openMoreTip')}">${panesText('panes.host.openMore')}</button>
          </div>
        </div>
      </div>
      <section class="chat-container">
        <div class="lair-pane-notice hidden" data-role="pane-notice" role="status"></div>
        <div class="messages" data-role="messages" role="log" aria-live="polite" aria-relevant="additions" aria-label="${panesText('panes.host.messagesAria')}"></div>
        <div class="streaming-indicator hidden" data-role="streaming-indicator">
          <div class="si-head">
            <span class="dot-pulse"><span></span></span>
            <span class="si-wait-icon" data-role="streaming-wait" aria-hidden="true"></span>
            <span class="streaming-label" data-role="streaming-label">${panesText('panes.host.thinking')}</span>
            <span class="si-time" data-role="streaming-time"></span>
            <span class="si-actions" data-role="streaming-actions"></span>
          </div>
        </div>
        <span class="sr-only" data-role="streaming-sr" role="status" aria-live="polite"></span>
        <div class="sent-pin-room" data-role="sent-pin-room" aria-hidden="true"></div>
        <div class="pane-note-slot" data-role="pane-note-slot"></div>
      </section>
      <div class="terminal-body hidden" data-role="terminal-body">
        <div class="terminal-notice hidden" data-role="terminal-notice" role="status">
          <span class="terminal-notice-text" data-role="terminal-notice-text"></span>
          <button type="button" class="btn btn-primary" data-terminal-action="restart">${panesText('panes.host.reopen')}</button>
          <button type="button" class="btn btn-ghost" data-terminal-action="close">${panesText('panes.host.closePane')}</button>
        </div>
      </div>
      <div class="held-queue-bar hidden" data-role="held-queue-bar"></div>
      <div class="message-queue hidden" data-role="message-queue"></div>`;
  // Follow-up suggestions scroll with the conversation as the message list's next sibling, safe from list rerenders.
  const suggestWrap = node('div', 'next-suggest-wrap hidden');
  suggestWrap.dataset.role = 'suggest-strip';
  host.querySelector('[data-role="messages"]')!.after(suggestWrap);
  // Place the restart row (batch or user_asked) at the bottom just below the chip strip (restart-tail.ts).
  const restartTail = node('div', 'restart-tail-wrap hidden');
  restartTail.dataset.role = 'restart-tail';
  suggestWrap.after(restartTail);
  // Standard pane header buttons for horizontal and vertical splits (CSS icons) and close.
  const actions = host.querySelector<HTMLElement>('[data-role="pane-actions"]')!;
  const action = (name: string, title: string, inner: string) => {
    const button = node('button', 'pane-action-btn');
    button.type = 'button';
    button.dataset.paneAction = name;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.innerHTML = inner;
    actions.append(button);
    return button;
  };
  // Back and forward conversation navigation appears only in the focused nonterminal header via app.css. refreshNavButtons sets availability.
  const navBack = action('session-back', navLabel('back'), icon('caret-left', 12, 'ic-inline'));
  const navForward = action('session-forward', navLabel('forward'), icon('caret-right', 12, 'ic-inline'));
  navBack.classList.add('pane-nav-btn');
  navForward.classList.add('pane-nav-btn');
  const untrackBack = trackNavButton(navBack);
  const untrackForward = trackNavButton(navForward);
  // Terminal panes only. Send selected text to the chat composer.
  action('to-chat', panesText('panes.host.toChat'), icon('chat-circle', 13, 'ic-inline'));
  // End action for temporary conversations only. Hide without rendering otherwise.
  action('end-temporary', panesText('panes.host.endTemporary'), icon('trash', 13, 'ic-inline'));
  // Omit the more menu (copy name or reference), Git and work materials buttons from conversation pane headers.
  // Access these via sidebar conversation menus or commands, top bar Git and the work materials section of the top bar file panel respectively.
  // One split icon opens a horizontal or vertical direction popover. On narrow screens CSS hides it and shows the overflow menu.
  const splitButton = action('split', panesText('panes.host.split'), icon('panes', 15, 'pane-split-btn-ico'));
  splitButton.setAttribute('aria-haspopup', 'menu');
  splitButton.setAttribute('aria-expanded', 'false');
  const more = action('more', commonText('common.moreActions'), icon('dots-three', 14, 'ic-inline'));
  more.classList.add('pane-more-btn');
  more.setAttribute('aria-haspopup', 'menu');
  action('close', panesText('panes.host.close'), icon('x', 12, 'ic-inline'));
  actions.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-pane-action]');
    if (!button || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    if (button.dataset.paneAction === 'close') closePane(pane);
    else if (button.dataset.paneAction === 'to-chat') sendSelectionToChat(pane);
    else if (button.dataset.paneAction === 'end-temporary') { const id = paneSession(pane)?.id; if (id) void endTemporary(id); }
    else if (button.dataset.paneAction === 'split') {
      // Use app.display.narrow like the overflow menu in context-menu-lists.ts.
      openPaneSplitPicker({
        anchor: button,
        runH: () => splitPane(pane.id, 'h'),
        runV: () => splitVertically(pane),
        keyH: keyOf('split') || '',
        keyV: keyOf('split-down') || '',
        hDisabled: app.display.narrow,
      });
    }
    else if (button.dataset.paneAction === 'more') { const bar = host.querySelector<HTMLElement>('[data-role="pane-bar"]'); if (bar) openContextMenuFor(bar, button); }
    else if (button.dataset.paneAction === 'session-back') requestNav('back', 'command');
    else if (button.dataset.paneAction === 'session-forward') requestNav('forward', 'command');
  });
  // Offer to open a terminal-detected local URL in the browser panel once. Dismiss with ×.
  host.querySelector<HTMLElement>('[data-role="pane-open-browser"]')!.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-browser-action]');
    if (!button || !pane.terminal) return;
    event.preventDefault();
    event.stopPropagation();
    if (button.dataset.browserAction === 'open') openDetected(pane, button);
    else dismissDetected(pane.terminal.id);
  });
  // Open the same options as the header plus button in this empty pane.
  const openMore = host.querySelector<HTMLButtonElement>('[data-role="pane-open-more"]')!;
  openMore.addEventListener('click', event => {
    event.stopPropagation();
    if (openMore.disabled) return;
    openMoreMenu?.(openMore, pane);
  });
  // Folder and branch chips open the pane project's file panel on its last tab after WHERE_OPEN_DELAY_MS. Double clicks enter solo view like the header without opening the panel.
  const where = host.querySelector<HTMLElement>('[data-role="pane-where"]')!;
  where.tabIndex = 0;
  where.setAttribute('role', 'button');
  // Worktree conversation chips open the worktree window.
  const openWhere = () => {
    if (where.dataset.worktree) { openWorktreeWindow(where.dataset.worktree, where, paneSession(pane)); return; }
    const session = paneSession(pane);
    if (session && generalChat(session)) { openProjectPanel(session.projectPath, where, 'files'); return; }
    const folder = projectFolder(pane); if (folder) openProjectPanel(folder, where);
  };
  let whereTimer: ReturnType<typeof setTimeout> | undefined;
  where.addEventListener('click', event => {
    event.stopPropagation();
    clearTimeout(whereTimer);
    whereTimer = undefined;
    if (event.detail >= 2) return;
    if (event.detail === 0) { openWhere(); return; }
    const sessionId = pane.sessionId;
    whereTimer = setTimeout(() => {
      whereTimer = undefined;
      if (!host.isConnected || pane.sessionId !== sessionId) return;
      openWhere();
    }, WHERE_OPEN_DELAY_MS);
  });
  where.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    clearTimeout(whereTimer);
    whereTimer = undefined;
    openWhere();
  });
  // For terminated or failed terminals, reopen in the same folder or close the pane.
  host.querySelector<HTMLElement>('[data-role="terminal-notice"]')!.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-terminal-action]');
    if (!button || !pane.terminal) return;
    if (button.dataset.terminalAction === 'restart') { if (!inputOpen()) return; restartTerminal(pane.terminal); focusTerminal(pane.terminal); }
    else closePane(pane);
  });
  // Double-click the title bar to maximize this pane alone and double-click again to restore the layout.
  // Drag the title bar onto another pane to swap positions.
  const bar = host.querySelector<HTMLElement>('[data-role="pane-bar"]')!;
  if (pane !== peekPane) wireTitleDrag(bar, pane);
  bar.addEventListener('dblclick', event => {
    if (pane === peekPane) return;
    if ((event.target as HTMLElement).closest('[data-pane-action], button') || paneGestureActive()) return;
    if (toggleSoloPane(pane)) event.preventDefault();
  });
  // .chat-container handles scrolling while .messages only grows.
  // Follow at the bottom. Show a per-pane jump-to-latest button when scrolling up to read.
  const scroller = host.querySelector<HTMLElement>('.chat-container')!;
  const messages = host.querySelector<HTMLElement>('[data-role="messages"]')!;
  const stopFolds = wireChatFolds(messages, scroller, () => { pane.follow = false; });
  const stopPark = wireTurnPark(pane, messages, scroller);
  // First disable following if scrolling above the last followed position (pane.followTop) left the bottom (leftBottom).
  // Otherwise enable and update position at the actual bottom (gap below BOTTOM_GAP). If still following elsewhere, only sync the actual position.
  // Resume following only on reaching the bottom again or clicking jump-to-latest to avoid pulling back upward wheel scrolls near the bottom.
  // Distance alone misclassified content growth between observer scrolling and event delivery as upward scrolling, disabling follow
  // in 5 to 8 of 16 simultaneous replies. Content growth never moves the scroll position upward.
  // Update this position when conversation changes or pane rearrangements scroll to a lower bottom (chat.ts render and restoreScroll below) to avoid comparing against the previous position.
  pane.followTop = scroller.scrollTop;
  const fab = node('button', 'scroll-bottom-fab hidden');
  fab.type = 'button';
  fab.title = panesText('panes.host.jumpLatest');
  fab.setAttribute('aria-label', fab.title);
  fab.innerHTML = icon('arrow-down', 18);
  fab.addEventListener('click', () => {
    // Close any earlier segment and jump to the bottom of the recent request window.
    if (pane.anchor || pane.anchorLoading) { showRecent(pane); fab.classList.add('hidden'); return; }
    // Enabling follow releases the sent question pin and spacer.
    releaseSentPin(pane, true);
    pane.follow = true;
    pane.followTop = scroller.scrollTop;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    fab.classList.add('hidden');
  });
  host.append(fab);
  // Reading scrollHeight and clientHeight per event forces layout. Batch events into one requestAnimationFrame read per frame.
  let scrollFrame = 0;
  const onScrollFrame = () => {
    scrollFrame = 0;
    if (!scroller.isConnected || revealing.has(pane.id)) return;
    const top = scroller.scrollTop;
    const gap = scroller.scrollHeight - top - scroller.clientHeight;
    // Handle scrolling during pinning first. Leaving the pin releases it but retains the spacer before applying rules below. Never enable follow at the bottom while pinned.
    const pinned = scrollSentPin(pane, top);
    // Earlier segments end before the conversation does. Keep the button visible and following off.
    if (pane.anchor) pane.follow = false;
    else if (!pinned) {
      if (leftBottom(pane, top, gap)) pane.follow = false;
      else if (gap < BOTTOM_GAP) { pane.follow = true; pane.followTop = top; }
      else if (pane.follow) pane.followTop = top;
    }
    // While pinned, show the button only if more content lies below the pane.
    fab.classList.toggle('hidden', pane.showingNew || (pinned ? gap < BOTTOM_GAP : pane.follow));
  };
  scroller.addEventListener('scroll', () => { if (!scrollFrame) scrollFrame = requestAnimationFrame(onScrollFrame); });
  // Keep the bottom anchored when existing content grows or the pane shrinks using ResizeObserver.
  const followTargets = [
    scroller,
    messages,
    // When reply suggestions appear or disappear, keep only following panes at the bottom. Leave readers who scrolled up alone.
    host.querySelector<HTMLElement>('[data-role="suggest-strip"]')!,
    host.querySelector<HTMLElement>('[data-role="restart-tail"]')!,
    // Observe this slot too so height changes as floating guidance appears, disappears or moves between panes preserve bottom following.
    host.querySelector<HTMLElement>('[data-role="pane-note-slot"]')!,
  ];
  const stopFollow = watchBottomFollow(pane, scroller, followTargets, gap => fab.classList.toggle('hidden', pane.showingNew || gap < BOTTOM_GAP));
  pane.dispose = () => {
    clearTimeout(announcers.get(pane.id)?.timer);
    announcers.delete(pane.id);
    indicatorClocks.delete(pane.id);
    stopFolds();
    stopPark();
    stopFollow(); releaseSentPin(pane, false); cancelAnimationFrame(scrollFrame); scrollFrame = 0; untrackBack(); untrackForward();
    clearTimeout(whereTimer);
    // Release browser card and image observers when closing the pane.
    removeBrowserMini(host.querySelector<HTMLElement>(':scope > .chat-container'));
  };
  // Header buttons defer focus decisions to close and split actions.
  // Only the continue request row runs immediately in inactive pane bodies. File names and whitespace can also trigger row buttons,
  // so intercept the first click during capture for all targets. Allow pointerdown for selection and dragging.
  let swallowClick = false;
  host.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement;
    swallowClick = false;
    if (pane === peekPane) return;
    const inBar = bar.contains(target);
    if (inBar && target.closest('[data-pane-action]')) return;
    // Shift+left-click selects panes for multi-conversation sending without activating the pane or triggering its buttons and links.
    if (multiHandleGesture(event, pane)) { swallowClick = true; return; }
    // A plain left click clears the selection and returns to just this pane.
    if (event.button === 0 && !event.shiftKey && clearMultiPanes()) syncComposer();
    const inactive = !isFocusedPane(pane);
    if (inactive && app.panes.length > 1 && !pane.terminal && !inBar && !target.closest('.next-suggestion-row')) swallowClick = true;
    // Immediately disable hover suppression (app.css pane-armed) on this press. Focus styling waits for render but the same press's context menu targets earlier.
    if (inactive) host.classList.add('pane-armed');
    focusPane(pane);
  });
  // Allow keyboard clicks (Enter or Space, detail 0) so stale state after releasing outside without a click cannot swallow keyboard actions.
  host.addEventListener('click', event => {
    if (!swallowClick || event.detail === 0) return;
    swallowClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  host.addEventListener('focusin', event => { if (!multiGesturing() && !(event.target as HTMLElement).closest('[data-pane-action]')) focusPane(pane); });
  pane.host = host;
  return host;
}

function applyFlex(element: HTMLElement, ratio: number) {
  element.style.flexGrow = '1';
  element.style.flexShrink = '1';
  element.style.flexBasis = paneBasisCalc(ratio);
  element.style.minWidth = '0';
  element.style.minHeight = '0';
}

function clearFlex(element: HTMLElement) {
  for (const name of ['flexGrow', 'flexShrink', 'flexBasis', 'minWidth', 'minHeight'] as const) element.style[name] = '';
}

/** Solo view toggle shared by header double-click and context menu. Return true on change. */
export function toggleSoloPane(pane: Pane): boolean {
  if (!app.tree) return false;
  const next = nextSoloPaneId(app.soloId, pane.id, leaves(app.tree));
  if (next === app.soloId) return false;
  setSoloPane(next);
  if (next) focusPane(pane);
  scheduleRender();
  return true;
}

/** Set explicit solo state for AI UI commands and pane moves. Enabling focuses the pane. Return false for a missing or sole pane and true on assignment. */
export function setPaneSolo(pane: Pane | null, on: boolean): boolean {
  if (!app.tree) return false;
  const ids = leaves(app.tree);
  if (on && (!pane || ids.length < 2 || !ids.includes(pane.id))) return false;
  const next = on && pane ? pane.id : null;
  if (next !== app.soloId) {
    setSoloPane(next);
    if (next && pane) focusPane(pane);
    scheduleRender();
  }
  return true;
}

/** Fit the display tree to available width before applying solo view. Always keep the focused pane visible. */
function displayTree(): TreeNode {
  const tree = app.tree ?? createLeaf(focusedPane().id);
  const fit = resolveDisplayTree(tree, app.display.width, app.focusedId, {
    prevLeafIds: app.display.resetHysteresis ? null : app.display.leafIds,
    requiredLeafIds: app.display.requiredIds,
  });
  applyDisplayFit(fit);
  let solo = normalizeSoloPaneId(app.soloId, leaves(tree));
  // Exit solo view when focus moves elsewhere, such as to an already open conversation, to reveal that pane.
  if (solo && solo !== app.focusedId) solo = null;
  setSoloPane(solo);
  // A single pane always fits. Retain solo view when opening panels narrows the pane area.
  return solo ? createLeaf(solo) : fit.displayTree;
}

/** Grid key shape. Include the retained share (keep) for splits pruned at narrow widths so ratio changes rebuild even identical shapes. */
function shape(tree: TreeNode): string {
  const walk = (node: TreeNode): unknown => (node.type === 'leaf' ? node.paneId : [node.dir, node.keep ? [node.keep[0].toFixed(4), node.keep[1].toFixed(4)] : 0, walk(node.a), walk(node.b)]);
  return JSON.stringify(walk(tree));
}

/**
 * Build nested splits from the display tree by moving existing pane elements and assigning ratios to both children.
 * For horizontal splits, enforce minimum widths from enclosed panes so pruning panes to fit never squeezes remaining panes below minimum.
 */
function buildGrid(tree: TreeNode): HTMLElement {
  const grid = node('div', 'pane-grid');
  const gap = tree.type === 'split' ? dividerPx() : 0;
  const walk = (current: TreeNode, parent: HTMLElement): HTMLElement | null => {
    if (current.type === 'leaf') {
      const pane = app.panes.find(candidate => candidate.id === current.paneId);
      if (!pane) return null;
      const host = paneHost(pane);
      parent.append(host);
      return host;
    }
    const wrap = node('div', 'pane-split');
    wrap.dataset.dir = current.dir;
    parent.append(wrap);
    const mins: [number, number] = current.dir === 'h' ? [treeRequiredWidth(current.a, gap), treeRequiredWidth(current.b, gap)]
      : [treeRequiredHeight(current.a, gap), treeRequiredHeight(current.b, gap)];
    const first = walk(current.a, wrap);
    wrap.append(paneDivider(current, mins));
    const second = walk(current.b, wrap);
    if (first) applyFlex(first, current.sizeA);
    if (second) applyFlex(second, 1 - current.sizeA);
    if (current.dir === 'h') {
      if (first) first.style.minWidth = `${mins[0]}px`;
      if (second) second.style.minWidth = `${mins[1]}px`;
    }
    return wrap;
  };
  const only = walk(tree, grid);
  if (tree.type === 'leaf' && only) clearFlex(only);
  return grid;
}

// Reparenting loses scroll positions. Record each before rebuilding and restore after attachment.
// Use sessionId to detect conversation changes while hidden.
// anchor records the top bubble and offset in a reading pane. After several detached frames, offscreen bubbles lose cached heights and revert to
// app.css contain-intrinsic-size estimates. The same scrollTop then points elsewhere, so restore relative to the bubble.
const scrolls = new Map<string, PaneScrollMemory>();
const rebuildingScrolls = new WeakMap<Pane, { saved: PaneScrollMemory; readingTurnRequested?: boolean }>();
// Track panes skipped while hidden (detached from DOM). Remove on renderPane after reattachment.
const stalePanes = new Set<string>();
export function scroller(pane: Pane) {
  return pane.host?.isConnected ? pane.host.querySelector<HTMLElement>('.chat-container') : null;
}
/** While awaiting restoration, never overwrite saved positions with newly attached elements still at scroll zero. */
let restoreQueued = false;
function rememberScroll(pane: Pane, beforeDetach = false) {
  if (revealing.has(pane.id) || rebuildingScrolls.has(pane)) return;
  const element = scroller(pane);
  if (!element) return;
  const top = element.scrollTop;
  // If set switching precedes the last user scroll's evaluation frame, account for leaving the pin before detaching.
  if (beforeDetach && sentPinHeld(pane) && element.clientHeight > 0) scrollSentPin(pane, top);
  const pin = pane.sentPin;
  scrolls.set(pane.id, { top, follow: pane.follow, sessionId: pane.sessionId ?? null, turnLimit: pane.turnLimit,
    anchor: pane.follow ? undefined : readingAnchor(element), jumpAt: messageJumpAt(element),
    expandedRestart: pane.expandedRestart,
    sent: pin?.sessionId === pane.sessionId && pin ? { room: pane.sentRoom, pin } : undefined });
}
function captureScroll() {
  if (!restoreQueued) for (const pane of app.panes) rememberScroll(pane);
  const kept = new Set(allPanes().map(pane => pane.id));
  for (const id of heldViews) if (kept.has(id)) heldViews.delete(id);
  for (const id of scrolls.keys()) if (!kept.has(id) && !heldViews.has(id)) scrolls.delete(id);
}
// Conversation panes removed from the list during set switches retain their elements and render caches. Preserve reading positions and pending catch-up flags
// even outside the list. Reattach via markRevealing and restoreScroll like previously hidden panes.
const heldViews = new Set<string>();
// Detaching panes drops composer or terminal focus to the document body. Record the focused element immediately before detachment and restore after reattachment
// only if the element survives and the user has not focused elsewhere (focus remains on body).
let heldFocus: HTMLElement | null = null;
function focusInPanes(list: readonly Pane[]): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && list.some(pane => pane.host?.contains(active)) ? active : null;
}
function restoreHeldFocus(element: HTMLElement | null) {
  const active = document.activeElement;
  if (element?.isConnected && (!active || active === document.body)) element.focus({ preventScroll: true });
}
/** Call just before removal while attached. Record reading position and input focus and mark stored. Terminal panes have no reading position. */
export function holdPaneViews(list: readonly Pane[]) {
  heldFocus = focusInPanes(list) ?? heldFocus;
  for (const pane of list) {
    if (pane.terminal) continue;
    rememberScroll(pane, true);
    stalePanes.add(pane.id);
    heldViews.add(pane.id);
  }
}
/** Clear reading position and storage marker when discarding a stored pane. */
export function forgetPaneView(pane: Pane) {
  const saved = rebuildingScrolls.get(pane)?.saved ?? scrolls.get(pane.id);
  rebuildingScrolls.delete(pane);
  scrolls.delete(pane.id); stalePanes.delete(pane.id); heldViews.delete(pane.id);
  if (!saved?.sessionId || saved.sessionId !== pane.sessionId) return;
  return pane.anchor ? { ...saved, prior: pane.anchor.map(turn => turn.id) } : saved;
}

/** Use the previous range and reading position on first content load. If discarded before loading, just pass the saved state along. */
export function restorePaneView(pane: Pane, saved: PaneScrollMemory) {
  if (pane.terminal || pane.sessionId !== saved.sessionId) return;
  setTurnWindow(pane, saved.turnLimit);
  pane.expandedRestart = saved.expandedRestart;
  if (saved.prior?.length && pane.sessionId) restoreTurnAnchor(pane, pane.sessionId, saved.prior);
  if (saved.sent?.pin.known) restoreSentWait(pane, saved.sent.pin);
  rebuildingScrolls.set(pane, { saved });
}
/** Binary search vertically ordered bubbles for the one crossing the scroll area's top edge and its offset. Read only on layout changes before rebuilding while layout is clean. */
function readingAnchor(element: HTMLElement): { id: string; off: number } | undefined {
  const items = element.querySelectorAll<HTMLElement>('.messages > .message[data-msg-id]');
  const edge = element.getBoundingClientRect().top;
  let lo = 0; let hi = items.length - 1; let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].getBoundingClientRect().bottom > edge + 1) { found = mid; hi = mid - 1; } else lo = mid + 1;
  }
  const item = found >= 0 ? items[found] : undefined;
  return item?.dataset.msgId ? { id: item.dataset.msgId, off: item.getBoundingClientRect().top - edge } : undefined;
}
// Waiting for the next rAF after moving the grid can expose one frame at scroll zero.
// Restore all pane positions together after this render's DOM changes and before display.
function scheduleRestoreScroll() {
  if (restoreQueued) return;
  restoreQueued = true;
  queueMicrotask(() => {
    restoreQueued = false;
    const settle = restoreScroll();
    finishReveal();
    settleScroll(settle);
  });
}
type ScrollPlan = {
  pane: Pane; element: HTMLElement; top: number; follow: boolean; jumpAt: number;
  anchor?: PaneScrollMemory['anchor']; sentRoom?: SentRoomMeasure; savedSent?: PaneScrollMemory['sent'];
};
function restoreScroll(): ScrollPlan[] {
  // Alternating scrollHeight reads and scrollTop writes forces layout per pane. Finish all reads before writes.
  const plans: ScrollPlan[] = [];
  const jumped: Pane[] = [];
  const older: Array<{ pane: Pane; turnId: string }> = [];
  for (const pane of app.panes) {
    const element = scroller(pane);
    const rebuilding = rebuildingScrolls.get(pane);
    const saved = rebuilding?.saved ?? scrolls.get(pane.id);
    if (!element || !saved) continue;
    if (saved.sessionId !== (pane.sessionId ?? null)) { rebuildingScrolls.delete(pane); continue; }
    if (rebuilding && (element.clientHeight === 0 || element.querySelector<HTMLElement>('[data-role="messages"]')?.dataset.sessionId !== pane.sessionId)) continue;
    // Distinguish pre-switch flicker from new navigation before restoration. New navigation also skips restoring saved follow and pin states.
    const jumpAt = messageJumpAt(element);
    if (jumpAt > saved.jumpAt) { rebuildingScrolls.delete(pane); if (pane.sentPin) jumped.push(pane); continue; }
    if (rebuilding) {
      if (pane.anchorLoading || pane.turnsWait) continue;
      // New requests while hidden can push the request being read outside the saved recent range.
      const turnId = saved.anchor?.id.split(':', 1)[0];
      if (!saved.prior && !rebuilding.readingTurnRequested && turnId && pane.olderTurnIds.includes(turnId)) {
        rebuilding.readingTurnRequested = true;
        older.push({ pane, turnId });
        continue;
      }
      rebuildingScrolls.delete(pane);
    }
    // Preserve the position if the pending send already aligned with the question during initial render.
    if (rebuilding && saved.sent?.pin.known && sentPinHeld(pane)) continue;
    const savedSent = rebuilding && saved.sent && !saved.sent.pin.known ? saved.sent : undefined;
    const pin = savedSent?.pin ?? pane.sentPin;
    const sentRoom = (rebuilding || revealing.has(pane.id)) && pin?.sessionId === saved.sessionId && pin.held
      ? measureSentRoom(pane, element, pin) : undefined;
    if (sentRoom && !sentRoom.release) {
      plans.push({ pane, element, top: sentRoom.top, follow: false, jumpAt, savedSent, sentRoom });
      continue;
    }
    // Reattached content starts at scroll zero. Preserve any position another operation set before restoration.
    if (!rebuilding && element.scrollTop !== 0) continue;
    const anchor = saved.follow ? undefined : saved.anchor;
    plans.push({ pane, element, top: saved.follow ? element.scrollHeight : anchorTop(element, anchor) ?? saved.top,
      follow: saved.follow, jumpAt, anchor, savedSent, sentRoom: sentRoom ?? undefined });
  }
  for (const pane of jumped) releaseSentPin(pane, false);
  // Read all heights, then write spacers, then set scrollTop.
  for (const plan of plans) {
    const pin = plan.savedSent?.pin;
    if (pin && plan.savedSent && !plan.sentRoom?.release)
      restoreSentPin(plan.pane, pin.sessionId, plan.sentRoom?.room ?? plan.savedSent.room, pin.top, pin.held, pin.msgId);
    if (plan.sentRoom) applySentRoom(plan.pane, plan.sentRoom);
    plan.pane.follow = plan.follow;
  }
  for (const plan of plans) plan.element.scrollTop = plan.top;
  // Read clamped results only after all writes. Sync pinned top to the actual position to avoid mistaking restoration for user scrolling and releasing the pin.
  for (const plan of plans) {
    if (plan.follow) plan.pane.followTop = plan.element.scrollTop;
    syncSentPinTop(plan.pane, plan.element.scrollTop);
  }
  for (const { pane, turnId } of older) ensureTurnShown(pane, turnId);
  if (older.length) scheduleRender();
  return plans.filter(plan => plan.anchor);
}
function settleScroll(plans: ScrollPlan[]) {
  // Nearby bubbles switch from estimated to actual heights on the next render. Browser anchoring can then grab another bubble and shift the reading position
  // by hundreds of pixels. Disable anchoring, realign to the same bubble the frame after measurement, then restore anchoring.
  // If code or the user moved meanwhile (message jump, bottom or manual scroll), only restore anchoring. Disabled anchoring rules out browser movement.
  // Preserve the previous reading anchor if catch-up rendering pinned a new question.
  const settle = plans.filter(plan => !sentPinHeld(plan.pane)).map(plan => ({ ...plan, written: plan.element.scrollTop }));
  if (!settle.length) return;
  for (const plan of settle) plan.element.style.overflowAnchor = 'none';
  // The first rAF can precede restored content paint. Correct after one paint when estimated heights change.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const tops = settle.map(plan => (plan.element.isConnected && !plan.pane.follow && !sentPinHeld(plan.pane) && Math.abs(plan.element.scrollTop - plan.written) < 1
      && messageJumpAt(plan.element) === plan.jumpAt ? anchorTop(plan.element, plan.anchor) : undefined));
    settle.forEach((plan, index) => {
      const top = tops[index];
      if (top !== undefined && Math.abs(plan.element.scrollTop - top) >= 1) { plan.element.scrollTop = top; syncSentPinTop(plan.pane, plan.element.scrollTop); }
      plan.element.style.overflowAnchor = '';
    });
  }));
}
/** scrollTop placing the saved bubble at its saved offset, or undefined if missing. */
function anchorTop(element: HTMLElement, anchor: { id: string; off: number } | undefined): number | undefined {
  const item = anchor ? element.querySelector<HTMLElement>(`.messages > .message[data-msg-id="${CSS.escape(anchor.id)}"]`) : null;
  return item && anchor ? element.scrollTop + item.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.off : undefined;
}
/**
 * Restore reattached hidden panes to their previous position before rendering missed updates.
 * If offscreen estimated heights change with content-visibility, realign once in settleScroll.
 * Rendering first anchors reading at scroll zero and skips restoration. Defer this pane's render until restored.
 */
const revealing = new Set<string>();
function markRevealing() {
  for (const pane of app.panes) {
    if (pane.terminal || !stalePanes.has(pane.id) || !scroller(pane)) continue;
    revealing.add(pane.id);
    // Discard the old position if the conversation changed while hidden. Rendering the new conversation scrolls to the bottom.
    if (scrolls.get(pane.id)?.sessionId !== (pane.sessionId ?? null)) scrolls.delete(pane.id);
  }
}
function finishReveal() {
  for (const id of Array.from(revealing)) {
    revealing.delete(id);
    const pane = app.panes.find(candidate => candidate.id === id);
    if (!pane?.host?.isConnected) continue;
    renderPane(pane);
    // Attach bubbles created while hidden without entrance effects as before. Leave continuously visible panes untouched.
    pane.host.querySelectorAll<HTMLElement>('.message').forEach(message => { if (message.style.animation !== 'none') message.style.animation = 'none'; });
  }
}

/** All conversation request IDs oldest first, including earlier requests outside the window. */
function paneTurnIds(pane: Pane): string[] {
  return [...pane.olderTurnIds, ...(pane.session?.turns ?? []).map(turn => turn.id)];
}
/** Request ID from a pane bubble's data-msg-id, either the ID itself or 'id:suffix'. Return null for unrelated rows. */
function turnOfMsgId(ids: Set<string>, msgId: string): string | null {
  if (ids.has(msgId)) return msgId;
  const cut = msgId.indexOf(':');
  return cut > 0 && ids.has(msgId.slice(0, cut)) ? msgId.slice(0, cut) : null;
}
/** For reload recovery, capture pane scroll position, bottom anchoring, expanded history range, top visible request and offset within it. Return null without rendered content. */
export function paneScrollState(pane: Pane): { top: number; follow: boolean; turnLimit: number; turnId: string | null; msgId: string | null; turnOffset: number; sentRoom: number; sentTop: number | null; sentHeld: boolean; sentMsg: string | null } | null {
  const element = scroller(pane);
  if (!element) return null;
  const ids = new Set(paneTurnIds(pane));
  const box = element.getBoundingClientRect();
  // Anchor to the actual top visible bubble using its full data-msg-id such as 'id:reply'. Measuring the request bubble would apply long reply offsets to another element.
  let turnId: string | null = null; let msgId: string | null = null; let turnOffset = 0;
  for (const row of Array.from(element.querySelectorAll<HTMLElement>('[data-msg-id]'))) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= box.top + 1) continue;
    const id = turnOfMsgId(ids, row.dataset.msgId ?? '');
    if (id) { turnId = id; msgId = row.dataset.msgId ?? null; turnOffset = rect.top - box.top; }
    break;
  }
  // Also save the sent question spacer and aligned position (defaults 0 and null) to prevent clamping to the bottom on pane recreation.
  const pin = pane.sentPin;
  return { top: element.scrollTop, follow: pane.follow, turnLimit: pane.turnLimit, turnId, msgId, turnOffset,
    sentRoom: pane.sentRoom, sentTop: pin && !pin.known ? pin.top : null, sentHeld: Boolean(pin && !pin.known && pin.held),
    sentMsg: pin && !pin.known ? pin.msgId : null }; // Preserve sent question pin state across reloads.
}
/** Apply restored scroll position. Return false before content renders so the caller can retry later. */
export function applyPaneScroll(pane: Pane, top: number, follow: boolean, turn?: { id: string | null; msgId?: string | null; offset: number }, sent?: { room: number; top: number | null; held?: boolean; msgId?: string | null }): boolean {
  const element = scroller(pane);
  if (!element || !pane.session) return false;
  // Write the spacer before scrollTop to prevent bottom clamping. Restore the saved held state with top unchanged.
  if (sent && sent.top !== null) restoreSentPin(pane, pane.session.id, sent.room, sent.top, sent.held === true, sent.msgId ?? null);
  // Restored held pins disable following regardless of saved follow state.
  if (sentPinHeld(pane)) follow = false;
  if (element.scrollHeight <= element.clientHeight) return false;
  // If the request still exists, wait for it to render and restore the offset within it. Otherwise use the pixel position.
  if (!follow && turn?.id && paneTurnIds(pane).includes(turn.id)) {
    const ids = new Set([turn.id]);
    const rows = Array.from(element.querySelectorAll<HTMLElement>('[data-msg-id]'));
    // Prefer the saved bubble. If rendering changed and it is absent, use the request's first bubble.
    const row = (turn.msgId ? rows.find(item => item.dataset.msgId === turn.msgId) : undefined) ?? rows.find(item => turnOfMsgId(ids, item.dataset.msgId ?? ''));
    if (!row) { if (ensureTurnShown(pane, turn.id)) scheduleRender(); return false; }
    pane.follow = false;
    element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - turn.offset;
    pane.followTop = element.scrollTop;
    syncSentPinTop(pane, element.scrollTop);
    return true;
  }
  pane.follow = follow;
  element.scrollTop = follow ? element.scrollHeight : top;
  pane.followTop = element.scrollTop;
  // Sync pin top to the actual position so restoration scroll events do not look like user movement.
  syncSentPinTop(pane, element.scrollTop);
  return true;
}

let gridObserver: ResizeObserver;
let observed: HTMLElement | null = null;
let stopSessionDrop: (() => void) | undefined;
/** Observe pane area width to adjust visible count. Start with window width to avoid incorrect measurements immediately after initial layout. */
function observeWidth(container: HTMLElement) {
  if (observed === container) return;
  observed = container;
  stopSessionDrop?.();
  stopSessionDrop = wirePaneSessionDrop(container);
  setDisplayWidth(window.innerWidth);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Workspace width including the right panel and divider determines the automatic set limit.
  const workspace = container.closest('#workspace');
  let workspaceWidth = 0;
  let viewHeight = 0;
  gridObserver?.disconnect();
  gridObserver = new ResizeObserver(entries => {
    let viewEntry: ResizeObserverEntry | undefined;
    let workspaceChanged = false;
    for (const entry of entries) {
      if (entry.target === workspace) {
        workspaceWidth = entry.contentRect.width;
        workspaceChanged = true;
      } else if (entry.target === container) {
        viewEntry = entry;
        viewHeight = entry.contentRect.width >= 0.5 ? entry.contentRect.height : 0;
        if (!workspace) workspaceWidth = entry.contentRect.width;
      } else if (entry.target.parentElement === container && entry.target.classList.contains('pane-grid')) {
        rememberGridBox(entry.contentRect.width, entry.contentRect.height);
        resetSessionDropCache();
      }
    }
    if ((workspaceChanged || viewEntry) && workspaceWidth >= 0.5 && viewHeight >= 0.5) {
      resizeAutoLayout(workspaceWidth, viewHeight);
    }
    if (!viewEntry) return;
    const { width, height } = viewEntry.contentRect;
    // Ignore zero width while settings obscure the pane area. Keep the pane count unchanged.
    if (width < 0.5 || height < 0.5) return;
    // Reevaluate display using observed size during drags. Return immediately otherwise.
    refreshSwapTarget({ width, height });
    resetSessionDropCache();
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (Math.round(width) === Math.round(app.display.width)) return;
      setDisplayWidth(width);
      scheduleRender();
    }, 100);
  });
  if (workspace) gridObserver.observe(workspace);
  gridObserver.observe(container);
  // Style changes alter pane gaps. Recompute visible count and rebuild the grid to update group minimum sizes and drag limits.
  new MutationObserver(() => { markDisplayReset(); gridKey = ''; scheduleRender(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui-style'] });
}

let gridKey = '';
bindGridRebuild(renderPanes);
bindTerminalPeek(sessionId => tryPeek(sessionId, 'attention', true));
bindShellPeek(terminal => openShellPeek(terminal, { paneHost, forgetPaneView }));
bindNewChatPeek(open => openNewPeek(open, { paneHost, forgetPaneView }));
// Equalizing or restoring sizes preserves structure and grid key. Rebuild once next render to apply ratios including divider segment positions.
bindGridReset(fresh => {
  if (!fresh) { gridKey = ''; return; }
  if (fresh.length && paneGestureActive()) endPaneGestures();
  for (const slot of document.querySelectorAll<HTMLElement>('#view-container [data-replace-pane]')) {
    const pane = fresh.find(item => item.id === slot.dataset.replacePane);
    if (!pane) { gridKey = ''; return; }
    const host = paneHost(pane);
    host.style.cssText = slot.style.cssText;
    slot.replaceWith(host);
  }
  sweepAnnouncers();
});
// Refresh working folder change and shell terminal open and reopen buttons when read-only access changes.
onInputOpenChange(() => scheduleRender());
// Desktop mouse side buttons navigate back and forward. Detach on unload except for persisted history entries that can return.
const stopHistoryInput = wireSessionHistoryInput();
window.addEventListener('pagehide', event => { if (!event.persisted) stopHistoryInput(); });
/** Render the pane grid. Rebuild only on visible layout changes and refresh contents every time. */
export function renderPanes() {
  const container = document.getElementById('view-container')!;
  observeWidth(container);
  const tree = displayTree();
  // Only the sole set pane decides the welcome screen. A new chat preview above it draws in its own host.
  const sole = app.panes[0];
  const welcome = app.panes.length === 1 && sole.showingNew;
  // Rerender the welcome screen only on list, working folder, execution availability or onboarding progress changes to preserve button focus.
  const key = welcome ? `welcome:${JSON.stringify([app.snapshot?.sessions, app.snapshot?.workspace, scopeShape(), app.newChat.projectPath, sole.dest, app.snapshot?.folders, app.creating, placeKey(sole.dest?.path || app.newChat.projectPath || app.snapshot?.workspace.path || ''),
    app.backendUnavailable, executionBlock(), app.snapshot?.firstRun, startGateClosed(), sole.id])}`
    : `grid:${app.soloId ? 'solo:' : ''}${shape(tree)}`;
  const multi = !welcome && tree.type === 'split';
  const solo = !welcome && Boolean(app.soloId) && !multi;
  if (key !== gridKey) {
    // End drags retaining old dividers or panes here. Segment rotation rebuilds before taking over the drag and is unaffected.
    endPaneGestures();
    resetSessionDropCache();
    captureScroll();
    const focusBefore = focusInPanes(app.panes) ?? heldFocus;
    heldFocus = null;
    const previousGrid = container.querySelector('.pane-grid');
    if (previousGrid) gridObserver.unobserve(previousGrid);
    if (welcome) {
      // The welcome key includes conversations, causing frequent rerenders during other runs. Move unchanged rows to keep user menus open.
      const next = welcomeScreen();
      const shown = container.querySelector('#welcome-banner');
      const fresh = next.querySelector('#welcome-banner');
      // When screen className changes (such as is-empty), composer and rows move. Close menus without moving rows to avoid stale menu coordinates.
      const shownScreen = container.querySelector('.welcome-screen');
      if (shown && fresh && shownScreen && shownScreen.className === next.className && sameStartRow(shown, fresh)) fresh.replaceWith(shown);
      else closeStartMenu();
      // Assign a pane ID so sidebar conversation drops recognize the welcome screen as that pane (pane-drop-target.ts).
      next.dataset.paneId = sole.id;
      container.replaceChildren(next);
    } else {
      closeStartMenu();
      const grid = buildGrid(tree);
      grid.classList.toggle('is-split', multi);
      grid.classList.toggle('is-solo', solo);
      // Restarting message entrance animations on reparenting would flash all content on each swap or split.
      // Attach with effects disabled, permanently suppress effects on existing messages, then remove the flag. Later messages animate normally.
      grid.classList.add('pane-reparenting');
      container.replaceChildren(grid);
      gridObserver.observe(grid);
      for (const message of Array.from(grid.querySelectorAll<HTMLElement>('.message'))) if (message.style.animation !== 'none') message.style.animation = 'none';
      grid.classList.remove('pane-reparenting');
      restoreHeldFocus(focusBefore);
      // A pane skipped while hidden has reattached. Restore position before display and then render missed updates via finishReveal.
      markRevealing();
      scheduleRestoreScroll();
      // Restart delegation card elapsed timers after reattaching pane DOM.
      ensureDelegationTicker();
    }
    // Clear closed panes' announcement and clock state on layout changes even when timers have stopped.
    sweepAnnouncers();
    gridKey = key;
    // Suspend or restore manual height only when the new conversation screen opens or closes, once here on layout change.
    holdHandHeight(welcome);
  }
  // Render detached panes once on reattachment, skipping full renders per event.
  if (!welcome) drawPanes(app.panes, true);
  if (peekPane) drawPanes([peekPane], true);
  // Clear markers here for panes closed while hidden. They never rerender and closing hidden panes at narrow widths leaves layout unchanged, skipping layout cleanup.
  for (const id of stalePanes) if (!heldViews.has(id) && !app.panes.some(pane => pane.id === id)) stalePanes.delete(id);
  sweepReplySummaries(); // Clean up even when closure leaves no rendered panes.
  document.body.classList.toggle('pane-split', multi);
  document.body.classList.toggle('pane-solo', solo);
  // Apply set and conversation backgrounds only to visible groups and panes after determining layout and set. All grid rebuilds pass here, including render and divider rotation via rebuildGrid.
  syncTargetBackgrounds();
}

type BottomScroll = Pick<FollowOwner, 'pane' | 'scroller'>;

function drawPanes(panes: Pane[], full: boolean) {
  const bottoms: BottomScroll[] | undefined = panes.length > 1 ? [] : undefined;
  for (const pane of panes) {
    if (drawsFully(pane)) renderPane(pane, bottoms);
    else renderHiddenPane(pane);
    if (full && pane.host?.isConnected) syncIconsIn(pane.host);
  }
  // Read all heights before scrolling panes with new conversations down together within this render.
  if (!bottoms?.length) return;
  const owners = bottoms.filter(({ pane, scroller }) => pane.follow && !pane.sentPin && scroller.isConnected);
  const heights = owners.map(({ scroller }) => scroller.scrollHeight);
  owners.forEach(({ scroller }, i) => { scroller.scrollTop = heights[i]; });
  for (const { pane, scroller } of owners) pane.followTop = scroller.scrollTop;
}

/** Render panes with conversation state changes only. Render everything if layout has yet to render. */
export function renderSessionPanes(panes: Pane[]) {
  if (gridKey.startsWith('grid:')) drawPanes(panes, false);
  else scheduleRender();
}

/** Header split button and double-click hint shared by chat and terminal panes. */
/** Header folder and branch label. Leave unchanged when content matches. */
function renderWhere(host: HTMLElement, where: { html: string; title: string; worktree?: string; hint?: string; aria?: string } | null) {
  const chip = host.querySelector<HTMLElement>('[data-role="pane-where"]')!;
  const key = where ? `${where.worktree ?? ''}\n${where.title}\n${where.html}\n${where.hint ?? ''}\n${where.aria ?? ''}` : '';
  if (chip.dataset.key === key) return;
  chip.dataset.key = key;
  if (where?.worktree) chip.dataset.worktree = where.worktree; else delete chip.dataset.worktree;
  chip.innerHTML = where?.html ?? '';
  const hint = where?.hint ?? (where?.worktree ? panesText('panes.host.worktreeTip') : panesText('panes.host.filesTip'));
  chip.title = where ? `${where.title}\n${hint}` : '';
  chip.setAttribute('aria-label', where ? `${where.title}. ${where.aria ?? (where.worktree ? panesText('panes.host.worktreeAria') : panesText('panes.host.filesAria'))}` : '');
  chip.classList.toggle('hidden', !where);
}

function renderBarControls(pane: Pane, host: HTMLElement) {
  // Prevent splitting while limited width reduces the displayed pane count.
  const splitButton = host.querySelector<HTMLButtonElement>('[data-pane-action="split"]')!;
  setIf(splitButton, 'disabled', app.display.narrow);
  setIf(splitButton, 'title', app.display.narrow ? narrowHint() : panesText('panes.host.split'));
  setAria(splitButton, 'aria-label', splitButton.title);
  setIf(host.querySelector<HTMLElement>('[data-role="pane-bar"]')!, 'title', app.soloId === pane.id ? panesText('panes.host.barSolo')
    : !app.soloId && app.panes.length > 1 ? panesText('panes.host.barMulti') : '');
}

/**
 * Terminal pane headers show shell name, >_ marker, title and status. Mount a terminal in the body in place of chat.
 * Always allow closing. Replace a sole terminal with a new chat pane.
 */
/** Engine terminal hook status text used only while the CLI is alive. */
function engineStateText(hook: 'working' | 'asking' | 'waiting' | 'ended'): string {
  return hook === 'ended' ? '' : panesText(`panes.pane.engineState.${hook}`);
}

/** Redraw the header engine logo only on engine change. Clear when absent in shell panes. */
function paintEngineMark(badge: HTMLElement, engine: EngineId | undefined): void {
  const mark = badge.querySelector<HTMLElement>('.pane-engine-mark')!;
  if (!engine) {
    if (mark.dataset.engine === undefined && !mark.firstChild) return;
    delete mark.dataset.engine;
    mark.innerHTML = '';
    badge.style.removeProperty('--ec');
    return;
  }
  if (mark.dataset.engine === engine) return;
  mark.dataset.engine = engine;
  mark.innerHTML = engineBrand(engine, 13);
  badge.style.setProperty('--ec', engineMarkColor(engine));
}

type SessionSummaries = NonNullable<typeof app.snapshot>['sessions'];
const summaryMaps = new WeakMap<SessionSummaries, Map<string, SessionSummaries[number]>>();
/** Look up conversation summaries by ID. Build one Map per conversation array (new per snapshot) to avoid full scans per pane. */
function summaryById(id: string): SessionSummaries[number] | undefined {
  const sessions = app.snapshot?.sessions;
  if (!sessions) return undefined;
  let map = summaryMaps.get(sessions);
  if (!map) { map = new Map(sessions.map(item => [item.id, item])); summaryMaps.set(sessions, map); }
  return map.get(id);
}

function renderTerminalPane(pane: Pane, host: HTMLElement) {
  const state = pane.terminal!;
  host.classList.toggle('focused', isFocusedPane(pane));
  host.classList.toggle('multi-selected', app.multiPanes.has(pane.id));
  if (pane.id !== app.focusedId) host.classList.remove('pane-armed');
  host.classList.add('is-terminal');
  const summary = state.sessionId ? app.snapshot?.sessions.find(item => item.id === state.sessionId) : undefined;
  // Engine terminals show engine color, name and conversation title. Shell terminals show shell name and window title or fallback folder.
  host.dataset.engine = state.engine ?? 'terminal';
  const label = state.shellLabel || panesText('panes.terminal.shell');
  const badge = host.querySelector<HTMLElement>('[data-role="pane-engine-badge"]')!;
  badge.classList.remove('hidden');
  badge.title = state.sessionId ? panesText('panes.pane.terminalNamed', { label }) : panesText('panes.pane.shellTerminal', { label });
  badge.setAttribute('aria-label', badge.title);
  badge.querySelector('.pane-engine-name')!.textContent = label;
  badge.querySelector('.pane-engine-term')!.classList.remove('hidden');
  paintEngineMark(badge, state.engine ?? undefined);
  badge.classList.remove('is-replying');
  const title = host.querySelector<HTMLElement>('[data-role="pane-title"]')!;
  title.textContent = state.sessionId ? summary?.title || panesText('panes.pane.terminalNamed', { label }) : terminalTitle(state);
  // A shell preview has no chat, and a folderless engine terminal no chat title, to name it.
  if (pane === peekPane) peekPane.peek.rename(title.textContent);
  // The neutral directory for folderless conversations is internal. Show no working folder and omit the folder badge.
  const noFolderCwd = Boolean(state.cwd) && isNoFolderPathShape(state.cwd);
  title.title = noFolderCwd ? commonText('common.noWorkFolder') : state.cwd;
  renderWhere(host, state.sessionId && !noFolderCwd ? whereHtml(state.cwd, title.textContent) : null);
  paintPaneColor(host, tagOfSession(state.sessionId));
  const status = host.querySelector<HTMLElement>('[data-role="pane-status"]')!;
  const hook = summary?.terminal?.state;
  const statusText = state.sessionId && state.status === 'running' && !state.resting && hook ? engineStateText(hook) : terminalStatusText(state);
  status.textContent = statusText;
  status.dataset.state = state.sessionId && state.status === 'running' && hook === 'working' ? 'busy'
    : state.sessionId && state.status === 'running' && hook === 'asking' ? 'asking' : state.status;
  status.classList.toggle('hidden', !statusText);
  host.querySelector<HTMLButtonElement>('[data-pane-action="close"]')!.disabled = false;
  const found = detectedUrl(state.id);
  const openBrowserChip = host.querySelector<HTMLElement>('[data-role="pane-open-browser"]')!;
  openBrowserChip.classList.toggle('hidden', !found);
  if (found) openBrowserChip.querySelector<HTMLElement>('[data-browser-action="open"]')!.title = panesText('panes.host.openBrowserUrlTip', { url: found });
  const toChat = host.querySelector<HTMLButtonElement>('[data-pane-action="to-chat"]')!;
  toChat.classList.remove('hidden');
  host.querySelector('[data-pane-action="end-temporary"]')?.classList.add('hidden');
  toChat.disabled = !state.hasSelection;
  toChat.title = state.hasSelection ? panesText('panes.host.toChat') : panesText('panes.host.toChatNone');
  toChat.setAttribute('aria-label', toChat.title);
  renderBarControls(pane, host);
  for (const selector of ['[data-role="pane-placeholder"]', '.chat-container', '[data-role="held-queue-bar"]', '[data-role="message-queue"]', '.next-suggest-wrap', '.restart-tail-wrap', '.scroll-bottom-fab']) {
    host.querySelector(selector)?.classList.add('hidden');
  }
  const body = host.querySelector<HTMLElement>('[data-role="terminal-body"]')!;
  body.classList.remove('hidden');
  // Launch the engine terminal CLI only when the pane becomes visible to avoid starting it while hidden.
  if (!state.sessionId || state.term || paneVisible(pane)) mountTerminal(state, body);
  const notice = host.querySelector<HTMLElement>('[data-role="terminal-notice"]')!;
  const ended = !state.resting && (state.status === 'exited' || state.status === 'failed');
  const blocked = Boolean(state.resting && state.restBlocked && paneVisible(pane));
  notice.classList.toggle('hidden', !ended && !blocked);
  const restart = host.querySelector<HTMLButtonElement>('[data-terminal-action="restart"]')!;
  restart.classList.toggle('hidden', blocked);
  restart.disabled = !inputOpen();
  restart.title = inputOpen() ? '' : inputBlockReason();
  if (blocked) {
    host.querySelector('[data-role="terminal-notice-text"]')!.textContent =
      panesText('panes.pane.resting');
  } else if (ended) {
    host.querySelector('[data-role="terminal-notice-text"]')!.textContent = state.status === 'failed'
      ? panesText('panes.pane.openFailed', { error: state.error ?? '' })
      : state.sessionId ? panesText('panes.pane.endedNamed', { label, code: state.exitCode ?? 0 }) : panesText('panes.pane.endedShell', { code: state.exitCode ?? 0 });
    host.querySelector<HTMLButtonElement>('[data-terminal-action="restart"]')!.textContent = state.sessionId && summary?.terminal?.started ? panesText('panes.host.resume') : panesText('panes.host.reopen');
  }
}

/** Fully render only terminal or attached panes. Restore positions first for reattached panes awaiting restoration. */
function drawsFully(pane: Pane) { return Boolean(pane.terminal) || (Boolean(pane.host?.isConnected) && !revealing.has(pane.id)); }

/** Detached chat panes update only data tracking and progress clock values without creating elements. renderPane renders fully once on reattachment. */
function renderHiddenPane(pane: Pane) {
  trackPaneMaterials(pane);
  if (pane.host) updateIndicator(pane);
  stalePanes.add(pane.id);
}

function renderPane(pane: Pane, bottoms?: BottomScroll[]) {
  stalePanes.delete(pane.id);
  const host = paneHost(pane);
  if (pane.terminal) renderSubStrip(pane, host);
  renderBudgetBar(pane, host);
  if (budgetClockNeeded(pane)) ensureIndicatorTicker();
  if (pane.terminal) {
    // Close menus opened in a new conversation pane when it becomes a terminal.
    closeStartMenu(host);
    // Clear pending loads and delay timers for terminal panes.
    syncPaneWait(pane, host, null, { changed: scheduleRender });
    const temporaryNote = host.querySelector('[data-role="pane-temporary"]');
    if (temporaryNote && !temporaryNote.classList.contains('hidden')) temporaryNote.classList.add('hidden');
    renderTerminalPane(pane, host);
    return;
  }
  const session = paneSession(pane);
  host.classList.toggle('focused', isFocusedPane(pane));
  host.classList.toggle('multi-selected', app.multiPanes.has(pane.id));
  if (pane.id !== app.focusedId) host.classList.remove('pane-armed');
  host.querySelector('[data-pane-action="to-chat"]')?.classList.add('hidden');
  host.querySelector('[data-role="pane-open-browser"]')?.classList.add('hidden');
  // Show engine and title from the list even before fetching content.
  const summary = !pane.showingNew && pane.sessionId ? summaryById(pane.sessionId) : undefined;
  const engine = pane.showingNew ? newChoice(pane).engine : session || summary ? engineIdOf(session?.engine ?? summary?.engine) : undefined;
  const badge = host.querySelector<HTMLElement>('[data-role="pane-engine-badge"]')!;
  badge.classList.toggle('hidden', engine === undefined);
  if (engine !== undefined) {
    host.dataset.engine = engine;
    setIf(badge, 'title', panesText('panes.host.engine', { engine: engineDisplayName(engine) }));
    setAria(badge, 'aria-label', badge.title);
    setText(badge.querySelector<HTMLElement>('.pane-engine-name')!, engineDisplayName(engine));
    badge.querySelector('.pane-engine-term')!.classList.add('hidden');
    paintEngineMark(badge, engine);
  } else {
    delete host.dataset.engine;
  }
  badge.classList.toggle('is-replying', summary ? isRowWorking(summary) : false);
  const title = host.querySelector<HTMLElement>('[data-role="pane-title"]')!;
  const namedSession = session ?? (pane.loadFailed ? undefined : summary);
  const temporary = pane.showingNew ? pane.newTemporary === true : namedSession?.temporary === true;
  if (pane === peekPane) {
    // Temporary chats have no title of their own, before or after sending.
    if (temporary) peekPane.peek.rename(panesText('panes.host.temporary'));
    else if (pane.showingNew) peekPane.peek.rename(panesText('panes.host.newChat'));
    else if (summary || session) peekPane.peek.rename((summary ?? session)!.title);
  }
  if (temporary) {
    // Replace temporary conversation titles with a small icon and temporary chat label matching header chips.
    if (!title.querySelector('.pane-temp-chip')) {
      const chip = node('span', 'pane-temp-chip');
      chip.innerHTML = `${icon('file-dashed', 12, 'ic-inline')}<span>${escapeHtml(panesText('panes.host.temporary'))}</span>`;
      title.replaceChildren(chip);
    }
    const label = !pane.showingNew && session && temporaryEnding(session.id) ? (endingNow.has(session.id) ? panesText('panes.host.temporaryEnding') : panesText('panes.host.temporaryFailed')) : panesText('panes.host.temporary');
    const labelNode = title.querySelector('.pane-temp-chip > span');
    if (labelNode && labelNode.textContent !== label) labelNode.textContent = label;
    setIf(title, 'title', pane.showingNew ? panesText('panes.host.temporaryTip') : session?.noFolder ? '' : session?.projectPath || '');
  } else {
    // Use the same failure message in the title and overlay on load failure.
    setText(title, pane.showingNew ? panesText('panes.host.newChat')
      : namedSession?.title
        || (pane.loadFailed ? panesText('panes.wait.failed') : panesText('panes.host.loadingChat')));
    setIf(title, 'title', session?.noFolder ? '' : session?.projectPath || '');
  }
  const endButton = host.querySelector<HTMLButtonElement>('[data-pane-action="end-temporary"]');
  endButton?.classList.toggle('hidden', !session?.temporary);
  // Keep temporary conversation guidance inside its pane. When off, update only hidden without computing text. Terminal panes were excluded above.
  const temporaryNote = host.querySelector<HTMLElement>('[data-role="pane-temporary"]')!;
  temporaryNote.classList.toggle('hidden', !temporary);
  if (temporary) {
    const line = temporaryLine();
    setText(temporaryNote, line);
    setIf(temporaryNote, 'title', `${line}\n\n${temporaryLineTitle()}`);
  }
  trackPaneMaterials(pane);
  // Show folder name and branch beside the title. New chats already show the folder on the working folder button in the empty pane, so omit it here.
  const noFolderChat = !pane.showingNew && session?.noFolder === true;
  const where = pane.showingNew || noFolderChat ? '' : session?.projectPath || '';
  // Append the extra folder line to the tooltip here for all three paths (worktree, conversation folder and regular folder).
  if (pane.showingNew || noFolderChat) renderWhere(host, null);
  else renderWhere(host, withFoldersTip(worktreeWhere(session) || chatFolderWhere(session) || (where ? whereHtml(where, temporary ? panesText('panes.host.temporary') : title.textContent ?? '') : null), session, where));
  paintPaneColor(host, pane.showingNew ? undefined : tagOfSession(session?.id));
  setIf(host.querySelector<HTMLButtonElement>('[data-pane-action="close"]')!, 'disabled', app.panes.length < 2);
  renderBarControls(pane, host);
  // Show a three-dot loading overlay or failure overlay inside the placeholder. Hide conversation rows while either is visible.
  const waiting = !app.backendUnavailable && !pane.showingNew && pane.sessionId && !session;
  // An archived conversation that cannot be read arrives without requests. Use the failure overlay in place of the empty list.
  const archiveProblem = !pane.showingNew && session && !session.turns.length ? pane.archiveProblem : undefined;
  const wait = archiveProblem || (!pane.showingNew && pane.sessionId && !session && pane.loadFailed) ? 'failed' as const
    : waiting ? 'chat' as const
    : !app.backendUnavailable && !pane.showingNew && session && (pane.anchorLoading?.veil || pane.turnsWait) ? 'turns' as const
    : null;
  const veiled = syncPaneWait(pane, host, wait, { failedReason: archiveProblem ? panesText(ARCHIVE_PROBLEM_TEXT[archiveProblem]) : pane.loadFailed ?? undefined, changed: scheduleRender });
  host.querySelector('[data-role="pane-placeholder"]')!.classList.toggle('hidden', !pane.showingNew && !veiled);
  const openMore = host.querySelector<HTMLButtonElement>('[data-role="pane-open-more"]')!;
  setIf(openMore, 'disabled', !inputOpen());
  setIf(openMore, 'title', inputOpen() ? panesText('panes.host.openMoreTip') : inputBlockReason());
  // Hide the chat area in new panes to center guidance across the full pane. Otherwise its space halves and it overlaps headers in short panes.
  const chat = host.querySelector<HTMLElement>('.chat-container')!;
  chat.classList.toggle('hidden', pane.showingNew || veiled);
  // Label a single pane as conversation and number multiple panes for accessibility.
  const chatLabel = pane !== peekPane && app.panes.length > 1 ? panesText('panes.host.chatPaneAria', { n: app.panes.indexOf(pane) + 1 }) : panesText('panes.host.chatAria');
  if (chat.getAttribute('aria-label') !== chatLabel) chat.setAttribute('aria-label', chatLabel);
  const placeholder = host.querySelector('.pane-placeholder-inner')!;
  const shownBanner = placeholder.querySelector('.lair-folder-banner');
  const nextBanner = pane.showingNew ? folderBanner(pane) : null;
  // Keep identical rows intact. Pressing a button in an inactive pane activates and rerenders it.
  // Recreating the row then removes the pressed button before release and loses the first click.
  // sameStartRow treats an open menu's aria-expanded="true" as false during comparison so opening alone never rebuilds the row.
  // Place the working folder row above the alternative opening buttons in new chat panes.
  if (!nextBanner) { if (shownBanner) { closeStartMenu(shownBanner); shownBanner.remove(); } }
  else if (!shownBanner) placeholder.insertBefore(nextBanner, placeholder.querySelector('.pane-placeholder-actions'));
  else if (!sameStartRow(shownBanner, nextBanner)) { closeStartMenu(shownBanner); shownBanner.replaceWith(nextBanner); }
  const notice = host.querySelector<HTMLElement>('[data-role="pane-notice"]')!;
  const lock = session ? paneLockNotice(pane) : '';
  setText(notice, lock ?? '');
  notice.classList.toggle('hidden', !lock);
  const messages = host.querySelector<HTMLElement>('[data-role="messages"]')!;
  if (pane.showingNew) {
    messages.replaceChildren(); delete messages.dataset.sessionId; pane.renderedKey = '';
    pane.follow = true;
    releaseSentPin(pane, true); // Release the pin and spacer on the new conversation screen.
    host.querySelector('.scroll-bottom-fab')?.classList.add('hidden');
  } else {
    renderMessages(pane, messages, engine => revealSetting({ page: 'engines', detail: engine }), rebuildingScrolls.get(pane)?.saved.sessionId, bottoms);
    if (rebuildingScrolls.has(pane) && session && !veiled) scheduleRestoreScroll();
    if (pane.anchor) host.querySelector('.scroll-bottom-fab')?.classList.remove('hidden');
  }
  if (session) refreshProgress(pane, session);
  renderSubStrip(pane, host);
  sweepReplySummaries(); // Clear cached summaries for conversations no longer in any pane after switching to a new conversation screen or closing a pane.
  renderQueueBars(pane, host);
  // Place follow-up suggestion chips below each pane's conversation.
  renderSuggestions(pane, host);
  renderRestartTail(pane, host, (session, item) => compactionRow(session, item));
  updateIndicator(pane);
}

/**
 * Visible status changes immediately. Update screen reader text after one second for ordinary changes, limiting continuous updates
 * to once every five seconds. Announce approval or question waits, stopping and completion immediately. Manage independently per pane and clean up on removal.
 */
interface Announcer { shown: string; pending: string; changedAt: number; firstAt: number; wroteAt: number; timer?: ReturnType<typeof setTimeout>; running: boolean; turnId?: string; sessionId?: string; watchedSessionId?: string }
const announcers = new Map<string, Announcer>();
const writing = new Map<string, { turnId: string; length: number; at: number }>();
const WRITING_MS = 2000;
const QUIET_MS = 1000;
const GAP_MS = 5000;

function announce(paneId: string, sr: HTMLElement, text: string, urgent: boolean, turnId?: string) {
  let state = announcers.get(paneId);
  if (!state) { state = { shown: sr.textContent ?? '', pending: '', changedAt: 0, firstAt: 0, wroteAt: 0, running: false }; announcers.set(paneId, state); }
  const current = state;
  // Write initial text immediately on request change to prevent the previous completion announcement lingering into the new request.
  if (turnId && current.turnId !== turnId) { current.turnId = turnId; current.wroteAt = 0; urgent = true; }
  const write = () => {
    if (current.timer) { clearTimeout(current.timer); current.timer = undefined; }
    current.wroteAt = Date.now();
    current.pending = current.shown = text;
    if (sr.textContent !== text) sr.textContent = text;
  };
  const flush = () => {
    current.timer = undefined;
    if (!sr.isConnected) { announcers.delete(paneId); return; }
    if (current.pending && current.pending !== current.shown) {
      current.shown = current.pending;
      current.wroteAt = Date.now();
      sr.textContent = current.pending;
    }
  };
  if (urgent) { if (text !== current.shown) write(); else current.pending = text; return; }
  if (text === current.pending) return;
  const now = Date.now();
  current.pending = text;
  if (text === current.shown) { if (current.timer) { clearTimeout(current.timer); current.timer = undefined; } return; }
  if (!current.timer) current.firstAt = now;
  current.changedAt = now;
  // Wait one second after changes stop or at most five seconds from the first continuous change. Space writes at least five seconds apart.
  const due = Math.max(Math.min(now + QUIET_MS, current.firstAt + GAP_MS), current.wroteAt + GAP_MS);
  if (current.timer) clearTimeout(current.timer);
  current.timer = setTimeout(flush, Math.max(0, due - now));
}

/** Clean up timers for removed panes. */
function sweepAnnouncers() {
  for (const [id, state] of announcers) {
    if (peekPane?.id === id || app.panes.some(pane => pane.id === id)) continue;
    if (state.timer) clearTimeout(state.timer);
    announcers.delete(id);
  }
  for (const id of Array.from(indicatorClocks.keys())) if (peekPane?.id !== id && !app.panes.some(pane => pane.id === id)) indicatorClocks.delete(id);
}

/** Per-pane clock values. since is the ISO reference time, sub selects subtask elapsed format and writingUntil ends the writing indicator (zero if absent). */
const indicatorClocks = new Map<string, { turnId?: string; since: string; sub: boolean; writingUntil: number }>();

/** Shared time formatting for events and clock ticks. */
function elapsedText(since: string, sub: boolean): string {
  const time = formatElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000)));
  return sub ? ` · ${panesText('panes.live.subtask', { time })}` : ` · ${time}`;
}

/** Store clock values and schedule a timer for attached panes. Detached panes schedule via renderPane → updateIndicator on reattachment. */
function noteClock(pane: Pane, clock: { turnId?: string; since: string; sub: boolean; writingUntil: number }) {
  indicatorClocks.set(pane.id, clock);
  // Skip timers while viewing older requests because the clock skips hidden progress rows.
  if (!pane.anchor && pane.host?.isConnected) ensureIndicatorTicker();
}

/**
 * Bottom progress row in conversation panes. Update visible status immediately and keep announcements separate via announce.
 * Elapsed time and progress log button are siblings outside it. Create the button once and update only text and ARIA. Only time changes every second.
 */
function updateIndicator(pane: Pane) {
  if (!pane.host) return;
  // Set aria-busy on conversation content only during requests to avoid repeated screen reader announcements per chunk. Clear below for terminals, absent requests and conversation changes.
  const logBox = pane.host.querySelector<HTMLElement>('[data-role="messages"]');
  const setBusy = (on: boolean) => {
    if (!logBox) return;
    if (on) { if (logBox.getAttribute('aria-busy') !== 'true') logBox.setAttribute('aria-busy', 'true'); } else logBox.removeAttribute('aria-busy');
  };
  if (pane.terminal) { setBusy(false); indicatorClocks.delete(pane.id); syncPaneBrowserMini(pane, false); return; }
  const indicator = pane.host.querySelector<HTMLElement>('[data-role="streaming-indicator"]')!;
  const turn = runningTurn(pane);
  // Context compaction also occupies the conversation's execution slot. Show elapsed time in the progress row.
  const compaction = turn ? undefined : runningCompaction(paneSession(pane));
  // Hide the trailing progress row while viewing earlier segments to avoid implying an older request is running.
  const hide = Boolean(pane.anchor) || (!turn && !compaction);
  // Look up the tab once for both card and progress row. Keep takeover text even in earlier segments.
  const turnSession = turn ? paneSession(pane) : undefined;
  const browserTab = turnSession ? browserTabFor(turnSession.id) : undefined;
  syncPaneBrowserMini(pane, Boolean(turn), browserTab);
  const slot = indicator.querySelector<HTMLElement>('[data-role="streaming-actions"]')!;
  const toggle = slot.querySelector<HTMLButtonElement>('[data-log-toggle]');
  // When the bottom button's request (dataset.turnId) stops running due to completion, a new request or automatic compaction, only if that button had focus
  // move focus to the completed request's card or trailing row button. Never scroll even for offscreen buttons. Leave focus alone without a target.
  // syncLogToggle below retargets the button to the new request.
  if (toggle && !pane.anchor && document.activeElement === toggle && toggle.dataset.turnId && toggle.dataset.turnId !== turn?.id) {
    const next = Array.from(pane.host.querySelectorAll<HTMLButtonElement>('.messages [data-log-toggle]'))
      .find(item => item.dataset.turnId === toggle.dataset.turnId && item.dataset.sessionId === toggle.dataset.sessionId);
    next?.focus({ preventScroll: true });
  }
  indicator.classList.toggle('hidden', hide);
  const label = indicator.querySelector<HTMLElement>('[data-role="streaming-label"]')!;
  const time = indicator.querySelector<HTMLElement>('[data-role="streaming-time"]')!;
  const wait = indicator.querySelector<HTMLElement>('[data-role="streaming-wait"]')!;
  const sr = pane.host.querySelector<HTMLElement>('[data-role="streaming-sr"]')!;
  const setLabel = (text: string, title = '') => {
    if (label.textContent !== text) label.textContent = text;
    if (label.title !== title) label.title = title;
  };
  const setTime = (iso: string, sub: boolean) => {
    const text = elapsedText(iso, sub);
    if (time.textContent !== text) time.textContent = text;
  };
  // Compact view hides the bottom row via .chat-container.has-work-line when a bubble contains a work row. Disable when absent or only progress is needed.
  const chatBox = pane.host.querySelector<HTMLElement>(':scope > .chat-container');
  const setWorkLineShown = (on: boolean) => { chatBox?.classList.toggle('has-work-line', on); };
  // Check and announce completion before branching on compaction. Use the completed request's status for the announcement.
  if (!turn) {
    setBusy(false);
    const state = announcers.get(pane.id);
    if (state?.running) {
      const current = paneSession(pane);
      // On conversation changes reset announcements silently. Announce only actual completion of that request in the same conversation.
      if (current?.id !== state.watchedSessionId) {
        state.running = false;
        state.turnId = undefined;
        state.watchedSessionId = undefined;
      } else {
        const ended = current?.turns.find(item => item.id === state.turnId);
        const text = ended?.status === 'completed' ? panesText('panes.live.completed') : ended?.status === 'interrupted' ? panesText('panes.live.interrupted')
          : ended?.status === 'failed' ? panesText('panes.live.failed') : ended?.status === 'unknown' ? panesText('panes.live.unknown') : '';
        if (text) {
          state.running = false;
          announce(pane.id, sr, text, true);
        }
      }
    }
    writing.delete(pane.id);
  }
  if (compaction) {
    label.classList.remove('hidden');
    setLabel(compaction.restart ? panesText('panes.live.compactRestart') : compaction.kind === 'summary' ? panesText('panes.live.compactSummary') : panesText('panes.live.compacting'));
    setTime(compaction.createdAt, false);
    noteClock(pane, { since: compaction.createdAt, sub: false, writingUntil: 0 });
    announce(pane.id, sr, label.textContent ?? '', false);
    indicator.classList.remove('needs-you');
    setWorkLineShown(false);
    toggle?.classList.add('hidden');
    return;
  }
  if (!turn) {
    // When out-of-request compaction ends, clear screen reader compaction text and discard pending compaction announcements. Preserve other text such as completion notices.
    const said = announcers.get(pane.id);
    const compactTexts = [panesText('panes.live.compactRestart'), panesText('panes.live.compactSummary'), panesText('panes.live.compacting')];
    if (said && (compactTexts.includes(said.shown) || compactTexts.includes(said.pending))) announce(pane.id, sr, compactTexts.includes(said.shown) ? '' : said.shown, true);
    setWorkLineShown(false); indicatorClocks.delete(pane.id); return;
  }
  const session = paneSession(pane);
  const waiting = (turn.approvals ?? []).some(item => item.status === 'pending');
  const stopping = turn.status === 'stopping';
  // Waiting for a taken-over tab's return uses the approval needs-you style. Compute priority at render time as stopping, approval wait, takeover, then ordinary text.
  // Takeover alone leaves progress unchanged because requests independent of that tab keep running. Browser cards and panels show tab takeover.
  // Only compact view uses the same warning for browser turns handed to users (waiting in turn.browser.waits) and pending async questions. Keep detailed and default stages unchanged.
  const simple = answerDetail() === 'simple';
  const takenOver = !stopping && !waiting && Boolean(turn.browser?.waits?.some(item => item.state === 'waiting' && (simple || item.kind === 'takeover')));
  const asking = simple && !stopping && !waiting && !takenOver && Boolean(session && asyncQuestionWaiting(session));
  const wasAttention = indicator.classList.contains('needs-you');
  indicator.classList.toggle('needs-you', waiting || takenOver || asking);
  // CSS draws user wait indicators via data-kind. Use hollow circles for approval and takeover and a question mark for questions, the only literal character.
  const questioning = waiting && (turn.approvals ?? []).some(item => item.status === 'pending' && (item.kind === 'question' || item.kind === 'elicitation'));
  const waitKind = asking || questioning ? 'ask' : 'approval';
  if (wait.dataset.kind !== waitKind) { wait.dataset.kind = waitKind; wait.textContent = waitKind === 'ask' ? '?' : ''; }
  let sub: string | undefined;
  let generic = false;
  if (stopping) setLabel(panesText('panes.live.stopping'));
  else if (takenOver) { const text = panesText('panes.live.browserTakenOver'); setLabel(text, text); }
  else if (asking) { const text = asyncQuestionStatusText(); setLabel(text, text); }
  else {
    // Announce writing only when reply text grew within two seconds.
    const length = turnDisplay(turn, true).body.length;
    let grow = writing.get(pane.id);
    if (!grow || grow.turnId !== turn.id) { grow = { turnId: turn.id, length, at: 0 }; writing.set(pane.id, grow); }
    if (length !== grow.length) { grow.length = length; grow.at = Date.now(); }
    const live = liveLabel(turn, turn.activity ?? [], Date.now() - grow.at < WRITING_MS, simple, session?.noFolder === true);
    // In compact view retain the previous wording for stages without new text (next step) to avoid flicker.
    if (!(live.keep && label.textContent && !wasAttention)) setLabel(live.label, live.title);
    // Compact view always measures from request start without switching to subtask timing.
    sub = simple ? undefined : live.subStartedAt;
    generic = Boolean(live.generic);
  }
  // Show subtask elapsed time for exactly one running subtask and request elapsed time otherwise. Compact view always uses request time.
  setTime(sub ?? turn.createdAt, Boolean(sub));
  // Hide generic working text, showing only a gray dot and time. Keep screen reader text unchanged.
  label.classList.toggle('hidden', generic && !waiting && !takenOver && !asking && !stopping);
  const grown = writing.get(pane.id);
  const writingUntil = !stopping && grown && Date.now() - grown.at < WRITING_MS ? grown.at + WRITING_MS : 0;
  noteClock(pane, { turnId: turn.id, since: sub ?? turn.createdAt, sub: Boolean(sub), writingUntil });
  // In compact view show the same status and time in the bubble's work row and hide the bottom row. Keep the bottom row visible until the bubble exists.
  setWorkLineShown(simple && paintWorkLine(pane.host, turn.id, { text: label.textContent ?? '', generic, attention: !stopping && (waiting || takenOver || asking), kind: waitKind, since: turn.createdAt }));
  announce(pane.id, sr, label.textContent ?? '', waiting || stopping || takenOver || asking, turn.id);
  const announcer = announcers.get(pane.id);
  if (announcer) { announcer.running = true; announcer.turnId = turn.id; announcer.watchedSessionId = session?.id; }
  setBusy(true);
  // Show the button only for nonempty progress logs. Create once and update only text (count and expansion) and ARIA.
  const show = Boolean(session && hasLogContent(turn));
  if (show && session) {
    const button = toggle ?? slot.appendChild(createLogToggle('si-log-toggle'));
    button.classList.remove('hidden');
    syncLogToggle(button, pane.id, session, turn);
  } else toggle?.classList.add('hidden');
  // The browser card (browser-mini.ts) floats outside progress at the pane's bottom right. syncPaneBrowserMini manages removal.
}

/** Show the browser card for active requests outside history and terminal panes when a tab is selectable or the browser is in use. Otherwise remove and stop image observation. */
function syncPaneBrowserMini(pane: Pane, running: boolean, tab?: PreviewTab) {
  const container = pane.host?.querySelector<HTMLElement>(':scope > .chat-container');
  if (!container) return;
  const session = running && !pane.anchor && !pane.terminal ? paneSession(pane) : undefined;
  const using = Boolean(session && browserUse(session.id));
  if (!session || (!tab && !using)) { removeBrowserMini(container); return; }
  syncBrowserMini(container, { sessionId: session.id, tab, using, onObserve: tab => observeTab(tab, pane), onStop: () => stopBrowserAgent(session.id) });
}

/**
 * Update only elapsed text every second. Start only for panes needing ticks, skip hidden windows and stop when none remain.
 * updateIndicator stores per-pane reference values in a map during events. The clock uses them only to write time text.
 */
let indicatorTicker: ReturnType<typeof setInterval> | undefined;

function ensureIndicatorTicker() {
  if (indicatorTicker) return;
  indicatorTicker = setInterval(tickIndicators, 1000);
}

function tickIndicators() {
  if (document.hidden) return;
  let ticked = 0;
  for (const [id, clock] of indicatorClocks) {
    const pane = peekPane?.id === id ? peekPane : app.panes.find(candidate => candidate.id === id);
    if (!pane) { indicatorClocks.delete(id); continue; }
    if (pane.anchor || !pane.host?.isConnected) continue;
    ticked += 1;
    if (clock.writingUntil && Date.now() >= clock.writingUntil) { updateIndicator(pane); continue; }
    // Find time elements by shared data-role within the pane host for both bottom progress and compact bubble work rows.
    const text = elapsedText(clock.since, clock.sub);
    // Write time alone without a separator in work rows, matching elapsedLabel in work-status.ts.
    if (clock.turnId) tickProgress(pane, clock.turnId);
    const bare = text.replace(/^ · /, '');
    pane.host.querySelectorAll<HTMLElement>('[data-role="streaming-time"]').forEach(time => { const want = time.closest('.work-line') ? bare : text; if (time.textContent !== want) time.textContent = want; });
  }
  // Sync elapsed budget bar minutes with this clock too. Only panes with minute changes rerender (budget-bar.ts).
  for (const pane of app.panes) {
    if (pane.anchor || !pane.host?.isConnected || !budgetClockNeeded(pane)) continue;
    ticked += 1;
    renderBudgetBar(pane, pane.host);
  }
  if (!ticked && indicatorTicker) { clearInterval(indicatorTicker); indicatorTicker = undefined; }
  sweepAnnouncers();
}

// Immediately refresh paused time labels when the window becomes visible again.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (indicatorTicker) { tickIndicators(); return; }
  for (const [id] of indicatorClocks) {
    const pane = peekPane?.id === id ? peekPane : app.panes.find(candidate => candidate.id === id);
    if (pane && !pane.anchor && pane.host?.isConnected) { ensureIndicatorTicker(); tickIndicators(); return; }
  }
});

export function focusCurrentPane() {
  const pane = focusedPane();
  if (pane.terminal) focusTerminal(pane.terminal);
  else if (pane.showingNew || paneSession(pane)) focusComposer();
}
