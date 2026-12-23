// Share selections by approval ID across conversation question cards (question.ts), the browser question band (browser-choice-band.ts)
// and mockups. Build answers centrally in answersOf and send through the existing respond-approval path.
// Clear state with dropPicks when cards render completed questions or the band sees resolved ones. Leave the global app object untouched.
import type { Approval, ApprovalQuestion } from '../shared/contracts.js';

/** Single question selection. mockup tells the card to mark the last choice as made in the mockup. */
export interface QuestionPick { picked: string[]; other: string; otherOn: boolean; mockup: boolean }

/** Strip the recommendation suffix only for display. Send the original label unchanged. */
export const RECOMMENDED_TAIL = /\s*\((?:recommended|추천|권장|권고)\)\s*$/i;

/** Keep pending selections by question card ID across rerenders. */
const picks = new Map<string, QuestionPick[]>();
/** Weakly map rendered cards to state synchronization callbacks so discarded cards can be collected. */
const syncers = new WeakMap<Element, () => void>();
const listeners = new Set<(approvalId: string) => void>();

/** Get this card's selections or initialize empty ones. */
export function picksOf(approval: Approval): QuestionPick[] {
  const found = picks.get(approval.id);
  if (found) return found;
  const made = (approval.questions ?? []).map((): QuestionPick => ({ picked: [], other: '', otherOn: false, mockup: false }));
  picks.set(approval.id, made);
  return made;
}

export function dropPicks(approvalId: string): void { picks.delete(approvalId); }

/** Single choice answers use the label or custom text. Multiple choice answers join labels and custom text with ", ". */
export function answerOf(question: ApprovalQuestion, pick: QuestionPick): string {
  const other = pick.otherOn ? pick.other.trim() : '';
  if (!question.multiSelect) return other || pick.picked[0] || '';
  return [...question.options.map(option => option.label).filter(label => pick.picked.includes(label)), ...(other ? [other] : [])].join(', ');
}

/** Map full questions to answers for submission. Return null if any answer is empty. */
export function answersOf(approval: Approval): Record<string, string> | null {
  const questions = approval.questions ?? [];
  const chosen = picksOf(approval);
  const entries = questions.map((question, index) => [question.question, answerOf(question, chosen[index])] as const);
  return entries.length && entries.every(([, answer]) => answer) ? Object.fromEntries(entries) : null;
}

const same = (left: string, right: string): boolean => left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * Resolve mockup labels to question and option indices within the supplied heading if present. Ignore only case and surrounding whitespace. Return null on mismatch.
 * Without a heading require the label to occur in exactly one question. Return null for ambiguity.
 */
export function findOption(approval: Approval, label: string, header?: string): { question: number; label: string } | null {
  const found: { question: number; label: string }[] = [];
  (approval.questions ?? []).forEach((question, index) => {
    if (header !== undefined && !same(question.header, header)) return;
    const option = question.options.find(item => same(item.label, label));
    if (option) found.push({ question: index, label: option.label });
  });
  return found.length === 1 ? found[0] : null;
}

/** Register a rendered question card and call refresh on state changes. */
export function watchCard(card: Element, refresh: () => void): void { syncers.set(card, refresh); }

function changed(approvalId: string): void {
  for (const card of Array.from(document.querySelectorAll(`.lair-question[data-approval-id="${CSS.escape(approvalId)}"]`))) syncers.get(card)?.();
  for (const listener of listeners) listener(approvalId);
}

/** Subscribe to selection changes from cards, bands or mockups. Call the returned function to unsubscribe. */
export function onPicksChange(listener: (approvalId: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A card changed its own selection. Notify the band and sync other panes' cards for the same approval, skipping the current card. */
export function notifyPicks(approvalId: string): void { changed(approvalId); }

/**
 * Select from a band or mockup. Replace single choices and disable custom text. For multiple choices toggle when requested or add otherwise.
 * When from is mockup the card marks the selection as made in the mockup.
 */
export function choose(approval: Approval, found: { question: number; label: string }, from: 'mockup' | 'band', toggle: boolean): void {
  const question = (approval.questions ?? [])[found.question];
  const pick = picksOf(approval)[found.question];
  if (!question || !pick) return;
  if (question.multiSelect) pick.picked = pick.picked.includes(found.label) ? (toggle ? pick.picked.filter(label => label !== found.label) : pick.picked) : [...pick.picked, found.label];
  else { pick.picked = [found.label]; pick.otherOn = false; }
  pick.mockup = from === 'mockup';
  changed(approval.id);
}
