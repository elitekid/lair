// Summary handoff UI for imported terminal history.
// Composer note (importSummaryNote) and three steps from preview confirmation through generation to review and handoff or discard. Generate only on user action, never per request.
// Avoid importing composer.ts because it calls importSummaryNote here. Use only state and blocked codes without comparing backend messages.
import type { EngineId, SessionView as Session } from '../shared/contracts.js';
import type { ImportSummaryPreview } from '../shared/requests/migrate.js';
import { importSummaryStateFor } from '../logic/import-summary.js';
import { importActionsOpen } from './import-card.js';
import { engineDisplayName, engineIdOf } from './engine-label.js';
import { confirmDialog, isTopModal, onModalDismiss, openModal, toast } from './modals.js';
import { app, paneSession, refreshAllAndWait, scheduleRender, setSessionBusy, type Pane } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { t as migrateText } from '../shared/i18n/migrate.js';

/** Composer note shape matches ComposerNote in composer.ts. */
export interface ImportSummaryNote { text: string; action: { label: string; run: () => void } }

/** Conversations with pending cancellation, confirmation or discard requests to prevent duplicate clicks. */
const deciding = new Set<string>();
/** Conversations with pending previews. */
const previewing = new Set<string>();

function failed(reason: unknown): void {
  toast(migrateText('migrate.import.failed', { reason: messageOf(reason) }), 7000);
}

/** Current pane conversation or none if changed, preventing actions on stale data at click time. */
function liveSession(pane: Pane, session: Session): Session | null {
  const live = paneSession(pane);
  return live && live.id === session.id ? live : null;
}

/** composer.ts supplies account and model labels to avoid a circular import of model-picker.ts. */
export interface ImportSummaryLabels {
  account(engine: EngineId, id: string | undefined): string;
  model(engine: EngineId, id: string): string;
}

/**
 * Show the composer note only for destinations outside the import source with no existing engine conversation there (logic/import-summary.ts).
 * Offer summary handoff for none, review for ready and withdrawal for confirmed. Omit off and running because an earlier progress note covers running.
 * On every render return early for non-imports. Detection costs about one turns.some pass. Omit in read-only views since requests would be rejected.
 */
export function importSummaryNote(pane: Pane, session: Session, labels: ImportSummaryLabels): ImportSummaryNote | null {
  if (!session.externalThread || session.temporary || app.summarizing.has(session.id) || !importActionsOpen()) return null;
  const to = engineIdOf(session.engine);
  const { state } = importSummaryStateFor(session, to, session.account);
  if (state === 'none') return { text: migrateText('migrate.import.note.none', { engine: to === session.externalThread.engine ? `${engineDisplayName(to)} · ${labels.account(to, session.account)}` : engineDisplayName(to) }), action: { label: migrateText('migrate.import.note.noneAction'), run: () => { void startImportSummary(pane, session, labels); } } };
  if (state === 'ready') return { text: migrateText('migrate.import.note.ready'), action: { label: migrateText('migrate.import.note.readyAction'), run: () => { void reviewImportSummary(session, pane); } } };
  if (state === 'confirmed') return { text: migrateText('migrate.import.note.confirmed'), action: { label: migrateText('migrate.import.note.confirmedAction'), run: () => { void withdrawImportSummary(pane, session); } } };
  return null;
}

async function readPreview(sessionId: string): Promise<ImportSummaryPreview> {
  return await window.lair.request({ kind: 'import-summary-preview', sessionId }) as ImportSummaryPreview;
}

/** Confirm the summarizer and destination in preview before invoking the paid model. Open text review for existing summaries. */
export async function startImportSummary(pane: Pane, session: Session, labels: ImportSummaryLabels): Promise<void> {
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return; }
  if (app.backendUnavailable || app.summarizing.has(session.id) || previewing.has(session.id)) return;
  previewing.add(session.id);
  let preview: ImportSummaryPreview;
  try { preview = await readPreview(session.id); }
  catch (reason) { failed(reason); return; }
  finally { previewing.delete(session.id); }
  if (preview.state === 'ready' || preview.state === 'confirmed') { await showReview(session, preview); return; }
  if (preview.blocked) { toast(migrateText('migrate.import.noSummarizer'), 5000); return; }
  if (preview.state !== 'none' || !preview.by) return;
  const to = engineDisplayName(preview.to);
  const by = engineDisplayName(preview.by);
  const where = [preview.byAccountName ? `${by} · ${preview.byAccountName}` : by, preview.model ? labels.model(preview.by, preview.model) : ''].filter(Boolean).join(' · ');
  const lines = [migrateText('migrate.import.confirm.by', { by: where }),
    migrateText('migrate.import.confirm.input', { turns: preview.turns, chars: preview.chars }),
    ...(preview.skipped ? [migrateText('migrate.import.confirm.skipped', { n: preview.skipped })] : []),
    preview.sameProvider ? migrateText('migrate.import.confirm.same', { by, to }) : migrateText('migrate.import.confirm.other', { to })];
  if (!await confirmDialog({ title: migrateText('migrate.import.confirm.title'), body: lines.join('\n'), confirmLabel: migrateText('migrate.import.confirm.ok') })) return;
  // Do not send if blocked or another summary started while the dialog was open.
  if (!inputOpen() || app.backendUnavailable || app.summarizing.has(session.id)) return;
  setSessionBusy('summarizing', session.id, true); scheduleRender();
  try { await window.lair.request({ kind: 'import-summary-start', sessionId: session.id, requestId: crypto.randomUUID(),
    // Send exactly what the user saw. The handler rejects changes made while the dialog was open.
    to: preview.to, ...(preview.toAccount ? { toAccount: preview.toAccount } : {}), summarizer: preview.by, ...(preview.byAccount ? { summarizerAccount: preview.byAccount } : {}) }); }
  catch (reason) { failed(reason); }
  finally { setSessionBusy('summarizing', session.id, false); await refreshAllAndWait(); scheduleRender(); }
}

/** Review generated text and choose handoff to the current destination or discard. */
export async function reviewImportSummary(session: Session, pane?: Pane): Promise<void> {
  if (!inputOpen()) { toast(inputBlockReason(true), 4000); return; }
  if (app.backendUnavailable || previewing.has(session.id)) return;
  previewing.add(session.id);
  let preview: ImportSummaryPreview;
  try { preview = await readPreview(session.id); }
  catch (reason) { failed(reason); return; }
  finally { previewing.delete(session.id); }
  if (pane && !liveSession(pane, session)) return;
  await showReview(session, preview);
}

async function showReview(session: Session, preview: ImportSummaryPreview): Promise<void> {
  const compactionId = preview.compactionId;
  if (!compactionId || !preview.text) return;
  const to = engineDisplayName(preview.to);
  const choice = await reviewModal({ title: migrateText('migrate.import.review.title', { to }), lead: migrateText('migrate.import.review.lead', { to }), text: preview.text,
    confirmLabel: preview.state === 'confirmed' ? '' : migrateText('migrate.import.review.confirm', { to }) });
  if (choice) await decide(session.id, compactionId, choice, { to: preview.to, ...(preview.toAccount ? { toAccount: preview.toAccount } : {}) });
}

/** Withdraw confirmation for this destination while keeping the summary. Send directly without a dialog since it is free and reversible. */
export async function withdrawImportSummary(pane: Pane, session: Session): Promise<void> {
  const live = liveSession(pane, session);
  if (!live) return;
  const { record } = importSummaryStateFor(live, engineIdOf(live.engine), live.account);
  if (record) await decide(live.id, record.id, 'cancel');
}

/** Include the displayed destination (preview to and toAccount) with confirm. cancel and discard need no destination. */
async function decide(sessionId: string, compactionId: string, decision: 'confirm' | 'cancel' | 'discard', target?: { to: EngineId; toAccount?: string }): Promise<void> {
  if (deciding.has(sessionId)) return;
  deciding.add(sessionId);
  try {
    if (decision === 'confirm') {
      if (!target) return;
      await window.lair.request({ kind: 'import-summary-decide', sessionId, compactionId, decision, ...target });
    } else await window.lair.request({ kind: 'import-summary-decide', sessionId, compactionId, decision });
  }
  catch (reason) { failed(reason); }
  finally { deciding.delete(sessionId); await refreshAllAndWait(); scheduleRender(); }
}

/**
 * Show text via textContent with capped height and scrolling. Build with openModal and onModalDismiss since modals.ts lacks a three-button dialog.
 * Omit handoff for empty confirmLabel (already confirmed). Return null on close.
 */
function reviewModal(options: { title: string; lead: string; text: string; confirmLabel: string }): Promise<'confirm' | 'discard' | null> {
  return new Promise(resolve => {
    const overlay = node('div', 'modal-overlay');
    overlay.dataset.importSummary = '';
    const modal = node('div', 'modal');
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', options.title);
    const body = node('pre', 'lair-import-review', options.text);
    body.tabIndex = 0;
    const close = node('button', 'btn btn-ghost modal-cancel', migrateText('migrate.import.review.close')); close.type = 'button';
    const discard = node('button', 'btn btn-danger', migrateText('migrate.import.review.discard')); discard.type = 'button';
    const buttons = node('div', 'modal-buttons');
    buttons.append(close, discard);
    let confirm: HTMLButtonElement | null = null;
    if (options.confirmLabel) {
      confirm = node('button', 'btn btn-primary modal-confirm', options.confirmLabel); confirm.type = 'button';
      buttons.append(confirm);
    }
    modal.append(node('div', 'modal-title', options.title), node('p', 'lair-import-review-lead', options.lead), body, buttons);
    overlay.append(modal);
    document.body.append(overlay);
    const release = openModal(overlay, modal, body);
    let done = false;
    const settle = (value: 'confirm' | 'discard' | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      release();
      resolve(value);
    };
    const onKey = (event: KeyboardEvent) => {
      if (!isTopModal(overlay) || event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation(); settle(null);
    };
    document.addEventListener('keydown', onKey, true);
    onModalDismiss(overlay, () => settle(null));
    close.addEventListener('click', () => settle(null));
    discard.addEventListener('click', () => settle('discard'));
    confirm?.addEventListener('click', () => settle('confirm'));
    let downOnOverlay = false;
    overlay.addEventListener('pointerdown', event => { downOnOverlay = event.target === overlay; });
    overlay.addEventListener('click', event => { if (downOnOverlay && event.target === overlay) settle(null); downOnOverlay = false; });
  });
}
