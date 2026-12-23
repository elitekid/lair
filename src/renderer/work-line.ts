// Compact mode groups tool logs, app actions and result cards behind one collapsed work row per reply.
// During execution show only the current step there. Share expansion state with the activity log via activity.ts setLogOpen.
import { syncChatFold } from './chat-folds.js';
import type { Session, Turn } from '../shared/contracts.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { node } from './util.js';
import { icon } from './icon-render.js';

/** Collapsed text includes duration, changed file count and a warning-colored partial verification notice. Use a work log label for unknown duration and only duration for no changes. */
function summaryEl(elapsed: string, files: number, refs: number, partial: boolean): HTMLElement {
  const text = node('span', 'work-line-text', elapsed ? convoText('convo.work.done', { elapsed }) : convoText('convo.work.doneNoTime'));
  if (files) text.append(` · ${convoText('convo.work.files', { n: files })}`);
  if (partial) text.append(' · ', node('span', 'work-files-note', convoText('convo.work.partial')));
  if (refs) text.append(` · ${convoText('convo.work.refs', { n: refs })}`);
  return text;
}

/** Completion indicator (check or exclamation) shared by compact work rows and other footer rows. Only aria-label and hover text, no visible text. */
export function outcomeMark(outcome: 'ok' | 'error'): HTMLElement {
  const label = convoText(outcome === 'ok' ? 'convo.work.endedOk' : 'convo.work.endedError');
  const mark = node('span', `work-line-outcome is-${outcome}`);
  mark.innerHTML = icon(outcome === 'ok' ? 'check' : 'exclamation-mark', 12);
  mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', label); mark.title = label;
  return mark;
}

/**
 * When live is present during execution, insert the current step in the work row and omit the collapsed text.
 * Show detail only when expanded, in order of work cards, app actions, tool logs and result cards.
 */
/** chat.ts passes required values and actions to prevent a circular dependency through activity.ts. */
export interface WorkLineHooks {
  elapsed: string; files: number; partial?: boolean; refs: number; open: boolean;
  /** Append status and elapsed elements from work-status.ts workStatusEls after live progress. When supplied, omit the generic working label even with empty progress. */
  statusEls?: HTMLElement[];
  /** Completed requests show a green check and errors an exclamation mark. Only hover text and aria-label, no visible text. */
  outcome?: 'ok' | 'error';
}

export function workGroup(session: Session, turn: Turn, live: HTMLElement | null, detail: HTMLElement[], hooks: WorkLineHooks): HTMLElement {
  const group = node('div', 'work-group');
  group.dataset.sessionId = session.id;
  group.dataset.turnId = turn.id;
  const open = hooks.open;
  group.classList.toggle('is-open', open);
  const line = node('button', 'work-line');
  line.type = 'button';
  // During execution attachProgress connects the right arrow to the button depending on image availability.
  const chevron = node('span', 'work-line-chevron', '›');
  if (!live) line.append(chevron);
  if (live) {
    line.classList.add('is-running');
    // Lead with three pulsing dots (.dot-pulse). While awaiting approval or answers, CSS hides them in favor of the status prefix indicator.
    const dots = node('span', 'dot-pulse work-line-dots'); dots.append(node('span'));
    dots.setAttribute('aria-hidden', 'true');
    line.append(dots);
    if (!hooks.statusEls?.length && !live.textContent) { live.textContent = convoText('convo.work.running'); live.classList.remove('hidden'); }
    line.append(...(hooks.statusEls ?? []));
  } else {
    if (hooks.outcome) {
      line.append(outcomeMark(hooks.outcome));
      if (hooks.outcome === 'error') line.append(node('span', 'work-line-outcome-text', convoText('convo.work.endedError')));
    }
    line.append(summaryEl(hooks.elapsed, hooks.files, hooks.refs, Boolean(hooks.partial)));
  }


  const row = node('div', 'work-line-row');
  row.append(line);
  group.append(row);
  if (live) {
    chevron.setAttribute('aria-hidden', 'true');
    row.append(chevron);
    const progress = node('div', 'work-line-progress');
    progress.append(live);
    const toggleProgress = () => {
      if (!progress.classList.contains('is-clipped')) return;
      syncChatFold(progress, progress.classList.toggle('is-full'), progress);
    };
    progress.addEventListener('click', toggleProgress);
    group.append(progress);
  }

  const body = node('div', 'work-detail');
  body.append(...detail);
  group.append(body);
  syncChatFold(line, open);
  return group;
}
