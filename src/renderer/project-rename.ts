// Project rename workflow.
// Rename folder and project together. Enter a name, preview (dryRun), confirm in a dialog, then commit. The backend decides and the UI selects messages by code.
// Avoid importing projects.ts because it calls this workflow, as with project-relocate.ts.
import type { Project } from '../shared/contracts.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import type { RelocatePlan } from '../shared/requests/project-relocate.js';
import { confirmDialog, promptModal, toast } from './modals.js';
import { planContent } from './project-relocate.js';
import { app, metadataBlocked, refreshAllAndWait, scheduleRender, setBusy } from './state.js';
import { messageOf } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';

/** Track active projects to block double clicks. Always remove entries on completion. */
const running = new Set<string>();

/** Lightweight synchronous menu label. The menu shares relocateMenuBlock with relocation for disabled reasons. */
export const renameMenuLabel = (): string => sidebarText('sidebar.projectRename.menu');

function blockedNow(): boolean {
  if (!metadataBlocked()) return false;
  toast(sidebarText(app.backendUnavailable ? 'sidebar.projects.blocked.offline' : 'sidebar.projects.blocked.busy'), 3500);
  return true;
}

/**
 * Start renaming unless the same project already has an active workflow.
 * Cancellation changes nothing. Notify on failure using the backend wire message.
 */
export async function startProjectRename(project: Project): Promise<void> {
  if (running.has(project.id)) { toast(sidebarText('sidebar.projectRename.busyToast'), 2500); return; }
  if (!inputOpen()) { toast(inputBlockReason(), 4000); return; }
  if (blockedNow()) return;
  running.add(project.id);
  try {
    // a. Prefill and select the current name. The backend validates format.
    const typed = await promptModal({
      title: sidebarText('sidebar.projectRename.prompt.title'),
      value: project.name,
      placeholder: sidebarText('sidebar.projectRename.prompt.hint'),
      confirmLabel: sidebarText('sidebar.projectRename.prompt.apply'),
      maxLength: 255,
    });
    if (typed === null) return;
    const name = typed.normalize('NFC').trim();
    // The backend compares the on-disk folder name because projects relocated in older versions may have different project and folder names.
    if (!name) return;
    if (blockedNow()) return;

    // b. Preview. Check kind because contracts.ts return overloads may omit rename-project.
    let plan: RelocatePlan;
    try {
      plan = await (window.lair.request({ kind: 'rename-project', projectId: project.id, name, dryRun: true }) as unknown as Promise<RelocatePlan>);
    } catch (reason) { toast(`${sidebarText('sidebar.projectRename.planFailed')} ${messageOf(reason)}`, 6000); return; }
    if (!plan || plan.kind !== 'relocate-plan') { toast(sidebarText('sidebar.projectRename.planFailed'), 6000); return; }

    // c. Confirm. Offer only Close when blocked.
    const blockedPlan = plan.blocks.length > 0;
    const yes = await confirmDialog({
      title: sidebarText('sidebar.projectRename.confirm.title'),
      body: sidebarText('sidebar.projectRename.confirm.intro', { from: project.name, to: name }),
      confirmLabel: sidebarText('sidebar.projectRename.confirm.apply'),
      cancelLabel: sidebarText('sidebar.projectRename.confirm.close'),
      defaultCancel: blockedPlan,
      content: planContent(plan),
    });
    if (!yes || blockedPlan || blockedNow()) return;

    // d. Commit with the preview's current path and plan ID, omitting path. Fetch and apply fresh state on success.
    setBusy('metadataBusy', true); scheduleRender();
    try {
      await window.lair.request({ kind: 'rename-project', projectId: project.id, name, expectFrom: plan.from, planId: plan.planId });
      toast(sidebarText('sidebar.projectRename.done', { from: project.name, to: name }), 4000);
    } catch (reason) {
      toast(`${sidebarText('sidebar.projectRename.failed')} ${messageOf(reason)}`, 7000);
    } finally {
      try { await refreshAllAndWait(); } finally { setBusy('metadataBusy', false); scheduleRender(); }
    }
  } finally { running.delete(project.id); }
}
