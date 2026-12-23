// Per-conversation approval changes. Export callable functions without creating DOM elements.
// The model popup row and conversation context menu both call setSessionApproval.
import type { ApprovalMode } from '../shared/contracts.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { app, refreshAllAndWait } from './state.js';
import { confirmDialog, toast } from './modals.js';
import { messageOf } from './util.js';

/** Scheduling and conversation changes supply their own initial full-access consent text to the shared flow. */
export interface FullConsentText {
  title: string;
  body: string;
  confirm: string;
  saveFailed: (reason: string) => string;
}

let pickedConsentSent = false;

/**
 * Called when a user with prior consent selects full access. Preserve existing consent and let the backend record missing OS user consent.
 * Send once per window to avoid snapshots on every selection. Retry on the next selection after failure without blocking selection.
 */
export function keepPickedConsent(): void {
  if (pickedConsentSent) return;
  pickedConsentSent = true;
  void window.lair.request({ kind: 'set-approval-consent' }).catch((reason: unknown) => { pickedConsentSent = false; console.warn('approval consent: not kept', reason); });
}

/**
 * Obtain initial consent on creation or change to full access. Record consent without changing global mode.
 * Return true without prompting if already granted. Return false on cancellation or recording failure.
 */
export async function ensureFullConsent(text: FullConsentText): Promise<boolean> {
  if (!app.snapshot) return true;
  if (app.snapshot.approvalConsented) { keepPickedConsent(); return true; }
  const ok = await confirmDialog({ title: text.title, body: text.body,
    confirmLabel: text.confirm, cancelLabel: commonText('common.cancel'), defaultCancel: true });
  if (!ok) return false;
  // The initial request also records consent. Avoid a duplicate fallback request even on uncertain outcomes (remote retransmission prompt).
  pickedConsentSent = true;
  try { await window.lair.request({ kind: 'set-approval-consent' }); }
  catch (reason) { toast(text.saveFailed(messageOf(reason)), 6000); return false; }
  await refreshAllAndWait();
  return true;
}

/**
 * Set ask, workspace or full for this conversation, or clear with null to follow schedule or app settings. Applies from the next request.
 * Obtain missing app consent before full access. The backend enforces this too. Return true on change.
 */
export async function setSessionApproval(sessionId: string, approval: ApprovalMode | null): Promise<boolean> {
  if (approval === 'full' && !await ensureFullConsent({
    title: modelsText('models.sessionApproval.consent.title'),
    body: modelsText('models.sessionApproval.consent.body'),
    confirm: modelsText('models.sessionApproval.consent.confirm'),
    saveFailed: reason => modelsText('models.sessionApproval.consent.saveFailed', { reason }),
  })) return false;
  let changed = false;
  try {
    await window.lair.request({ kind: 'set-session-approval', sessionId, approval });
    changed = true;
  } catch (reason) { toast(modelsText('models.sessionApproval.error', { reason: messageOf(reason) }), 5000); }
  finally { try { await refreshAllAndWait(); } catch { /* The next refresh will reconcile the UI. */ } }
  return changed;
}
