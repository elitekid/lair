// Show a band below the browser header when the visible tab's owning conversation has a pending question.
// Each question gets a row of text and choice chips (toggle for multiple selections), followed by submit. Mockup picks (lair:browser-choice) share approval-keyed question-picks.ts state
// with the conversation card and band. Submit via respond-approval (approval-response.ts) using answersOf. Keep custom input on the card only.
// Without a pending question append the choice to that conversation's composer without sending.
import type { Approval, PreviewBrowserBridge, PreviewTab, Session, Turn } from '../shared/contracts.js';
import type { PreviewChoice } from '../shared/preview-bridge.js';
import { sessionInfo } from './browser-agent-bar.js';
import { approvalKey, respondApproval, type ApprovalIds } from './approval-response.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup } from './context-menu.js';
import { choose, dropPicks, findOption, onPicksChange, picksOf, RECOMMENDED_TAIL, answerOf, answersOf } from './question-picks.js';
import { sessionPanes, app, drafts, focusPane, peekPane, paneSession } from './state.js';
import { node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { t } from '../shared/i18n/browser.js';
import { t as chatText } from '../shared/i18n/chat.js';

export interface ChoiceBandDeps {
  /** Composer character limit supplied from browser-panel.ts COMPOSER_MAX. */
  composerMax: number;
  /** Currently visible panel tab. */
  tab(): PreviewTab | undefined;
  /** Mockup selection bridge. Without it the band and chips still work but receive no mockup selections. */
  events(): PreviewBrowserBridge | undefined;
  /** Brief panel notice. */
  notify(text: string): void;
  /** Append to that conversation's composer using fillComposer from composer.ts supplied by the panel to avoid circular imports. */
  fill(sessionId: string, text: string): Promise<boolean>;
}

export interface ChoiceBand {
  el: HTMLElement;
  /** Redraw only on approval or selection changes. Skip identical signatures. */
  paint(): void;
  /** Release subscriptions and menu registrations on redraw or teardown. */
  dispose(): void;
}

interface Waiting { session: Session; turn: Turn; approval: Approval }

/** Find pending questions newest turn first. Only conversations open in panes are known. */
function waitingQuestion(sessionId: string): Waiting | null {
  for (const pane of sessionPanes()) {
    const session = paneSession(pane);
    if (session?.id !== sessionId) continue;
    for (let index = session.turns.length - 1; index >= 0; index--) {
      const turn = session.turns[index];
      if (turn.status !== 'waiting-approval') continue;
      const approval = (turn.approvals ?? []).find(item => item.kind === 'question' && item.status === 'pending' && !item.auto);
      if (approval) return { session, turn, approval };
    }
  }
  return null;
}

const idsOf = ({ session, turn, approval }: Waiting): ApprovalIds => ({ sessionId: session.id, turnId: turn.id, attemptId: approval.attemptId, approvalId: approval.id });

export function createChoiceBand(deps: ChoiceBandDeps): ChoiceBand {
  const el = node('div', 'browser-choice-band');
  el.hidden = true;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', t('browser.choice.aria'));
  /** Last structure signature (approval ID and questions), rendered questions for menus and cleanup, and brief band notice. */
  let shown = '';
  let waiting: Waiting | null = null;
  let notice = '';
  /** Sync existing DOM to selection and progress. For unchanged approvals call only this without rebuilding. */
  let refresh: () => void = () => undefined;
  /** Map seen question approvals to conversation IDs to clear retained offscreen picks when approval ends or the conversation is deleted. */
  const seen = new Map<string, string>();
  /** Last scanned conversation list and pane conversation objects. sweep skips unchanged references. */
  let swept: unknown[] = [];

  /** Close open chip menus before clearing or rebuilding to prevent stale actions. */
  const closeChipMenu = (): void => closeContextMenuIn(el, '.browser-choice-chip');

  /** Clear picks only when a visible conversation's approval is no longer pending or the conversation leaves the list. Hiding alone is insufficient. */
  function sweep(keep: string | undefined): void {
    if (!seen.size) return;
    // paint runs on tab notifications and resize. Unchanged list and pane objects imply unchanged approvals since updates replace objects. Skip scanning.
    const refs: unknown[] = [app.snapshot, ...sessionPanes().map(paneSession)];
    if (refs.length === swept.length && refs.every((item, index) => item === swept[index])) return;
    swept = refs;
    for (const [approvalId, sessionId] of seen) {
      if (approvalId === keep) continue;
      const session = sessionPanes().map(paneSession).find(item => item?.id === sessionId);
      const found = session?.turns.flatMap(turn => turn.approvals ?? []).find(item => item.id === approvalId);
      const gone = session ? found !== undefined && found.status !== 'pending' : (app.snapshot ? !app.snapshot.sessions.some(item => item.id === sessionId) : false);
      if (!gone) continue;
      dropPicks(approvalId);
      seen.delete(approvalId);
    }
  }

  const pickChip = (approval: Approval, question: number, label: string): void => {
    // Questions can finish while menus remain open. Select only while this approval is pending.
    const live = waiting && waitingQuestion(waiting.session.id);
    if (!live || live.approval.id !== approval.id) return;
    if (!inputOpen()) { notice = inputBlockReason(); paint(); return; }
    notice = '';
    choose(live.approval, { question, label }, 'band', true);
  };

  function paint(): void {
    const tab = deps.tab();
    const now = tab?.ownerSessionId ? waitingQuestion(tab.ownerSessionId) : null;
    if (now) seen.set(now.approval.id, now.session.id);
    sweep(now?.approval.id);
    waiting = now;
    if (!now) {
      if (!el.hidden) { closeChipMenu(); el.hidden = true; el.replaceChildren(); }
      shown = '';
      notice = '';
      refresh = () => undefined;
      return;
    }
    const { approval } = now;
    const signature = JSON.stringify([approval.id, approval.questions]);
    if (signature !== shown) { shown = signature; build(approval); }
    refresh();
  }

  /** Rebuild only on approval changes. refresh updates selection, progress and notices in existing DOM. */
  function build(approval: Approval): void {
    closeChipMenu();
    const chipRows: Array<Array<{ chip: HTMLButtonElement; label: string }>> = [];
    const others: HTMLElement[] = [];
    const rows = (approval.questions ?? []).map((question, index) => {
      const row = node('div', 'browser-choice-row');
      const text = node('span', 'browser-choice-q', (question.header || question.question).replace(/\s+/g, ' ').trim());
      text.title = question.question;
      const chips = node('span', 'browser-choice-chips');
      const mine: Array<{ chip: HTMLButtonElement; label: string }> = [];
      for (const option of question.options) {
        const shownLabel = option.label.replace(RECOMMENDED_TAIL, '') || option.label;
        const chip = node('button', 'browser-choice-chip', shownLabel);
        chip.type = 'button';
        chip.title = option.description || shownLabel;
        chip.dataset.approvalId = approval.id;
        chip.dataset.question = String(index);
        chip.dataset.label = option.label;
        chip.addEventListener('click', () => pickChip(approval, index, option.label));
        chips.append(chip);
        mine.push({ chip, label: option.label });
      }
      chipRows.push(mine);
      // Show only a short preview of custom answers entered on the card.
      const other = node('span', 'browser-choice-other');
      other.hidden = true;
      others.push(other);
      chips.append(other);
      row.append(text, chips);
      return row;
    });
    const send = node('button', 'btn btn-primary browser-choice-send', t('browser.choice.send'));
    send.type = 'button';
    send.addEventListener('click', () => {
      const now = waiting;
      const answers = now && now.approval.id === approval.id ? answersOf(now.approval) : null;
      if (!now || !answers || send.disabled) return;
      void respondApproval(idsOf(now), { decision: 'accept', answers }, reason => chatText('chat.approval.answerFailed', { reason }));
    });
    const foot = node('div', 'browser-choice-foot');
    const note = node('span', 'browser-choice-note');
    note.setAttribute('role', 'status');
    foot.append(note, send);
    el.replaceChildren(...rows, foot);
    el.hidden = false;
    refresh = () => {
      const now = waiting;
      if (!now || now.approval.id !== approval.id) return;
      const key = approvalKey(idsOf(now));
      const busy = app.responding.has(key);
      const error = app.approvalErrors.get(key) ?? '';
      const chosen = picksOf(now.approval);
      (now.approval.questions ?? []).forEach((question, index) => {
        for (const { chip, label } of chipRows[index]) {
          const picked = chosen[index].picked.includes(label) && (question.multiSelect || !chosen[index].otherOn);
          chip.classList.toggle('is-picked', picked);
          chip.setAttribute('aria-pressed', String(picked));
          chip.disabled = busy;
        }
        const written = chosen[index].otherOn && !question.multiSelect ? answerOf(question, chosen[index]) : '';
        others[index].textContent = written;
        others[index].hidden = !written;
      });
      send.textContent = busy ? t('browser.choice.sending') : t('browser.choice.send');
      send.disabled = busy || !inputOpen() || !answersOf(now.approval);
      note.textContent = error || notice;
      note.classList.toggle('is-error', Boolean(error));
    };
  }

  /** Without questions append the pick without sending to this conversation only. Leave other conversations and panes untouched. */
  async function fillFromMockup(choice: PreviewChoice): Promise<void> {
    const pane = sessionPanes().find(item => paneSession(item)?.id === choice.sessionId);
    if (!pane) { deps.notify(t('browser.panel.previewFailed')); return; }
    if (!inputOpen()) { deps.notify(inputBlockReason()); return; }
    const text = t('browser.choice.composerText', { label: choice.label });
    const draft = drafts.get(choice.sessionId)?.text ?? '';
    // Avoid duplicate sentences on consecutive clicks of the same choice.
    if (draft.trimEnd().endsWith(text)) return;
    if (draft.length + text.length + 2 > deps.composerMax) { deps.notify(t('browser.panel.previewTooLong')); return; }
    if (!peekPane && app.focusedId !== pane.id) focusPane(pane);
    if (!await deps.fill(choice.sessionId, text)) { deps.notify(t('browser.panel.previewFailed')); return; }
    deps.notify(t('browser.panel.inserted', { aim: sessionInfo(choice.sessionId).title }));
  }

  function onChoice(choice: PreviewChoice): void {
    const asked = waitingQuestion(choice.sessionId);
    if (!asked) { void fillFromMockup(choice); return; }
    if (!inputOpen()) { deps.notify(inputBlockReason()); return; }
    const found = findOption(asked.approval, choice.label, choice.question);
    // For unmatched option labels show a band notice without selecting.
    if (!found) { notice = t('browser.choice.noMatch', { label: choice.label }); paint(); return; }
    notice = '';
    choose(asked.approval, found, 'mockup', false);
  }

  /** Build chip context menus synchronously using only chip values and currently rendered questions. */
  function chipMenu(chip: Element): MenuGroup[] | null {
    const data = (chip as HTMLElement).dataset;
    const now = waiting;
    if (!now || !data.approvalId || now.approval.id !== data.approvalId) return null;
    const approval = now.approval;
    const question = Number(data.question);
    const label = data.label ?? '';
    const cardId = approval.id;
    return [[
      { label: t('browser.choice.menuPick'), disabled: (chip as HTMLButtonElement).disabled ? t('browser.choice.sending') : undefined, run: () => pickChip(approval, question, label) },
      {
        label: t('browser.choice.menuCard'),
        run: () => {
          const card = document.querySelector(`.lair-question[data-approval-id="${CSS.escape(cardId)}"]`);
          if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' }); else deps.notify(t('browser.choice.noCard'));
        },
      },
    ]];
  }

  // dispose releases all registrations and subscriptions. Sync existing DOM only for current approval picks from cards, chips or mockups. Ignore other approvals.
  const stopPicks = onPicksChange(approvalId => { if (waiting?.approval.id === approvalId) refresh(); });
  const stopChoice = deps.events()?.onChoice?.(onChoice);
  const stopMenu = registerContextMenu({ selector: '.browser-choice-chip', longPress: true, build: chipMenu });
  const dispose = (): void => { stopPicks(); stopChoice?.(); stopMenu(); closeChipMenu(); };

  return { el, paint, dispose };
}
