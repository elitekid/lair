// Project folder relocation UI.
// The menu item and missing folder locator both call startProjectRelocate.
// Choose a folder, check scope and trust as during registration, preview with dryRun, confirm and commit. The backend decides and the UI selects messages by code.
import type { Project } from '../shared/contracts.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import type { RelocateBlockCode, RelocateCounts, RelocatePlan } from '../shared/requests/project-relocate.js';
import { confirmBroadFolder, retryOnBroadRefusal } from './broad-folder-confirm.js';
import { chooseFolder } from './host-folder.js';
import { confirmDialog, toast } from './modals.js';
import { confirmTrust, outsideRoot } from './project-trust.js';
import { app, metadataBlocked, refreshAllAndWait, scheduleRender, setBusy } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen } from './view-only.js';

/** Track active projects to prevent double clicks. Always remove them when finished. */
const running = new Set<string>();

const BLOCK_KEYS = {
  'no-workspace': 'sidebar.relocate.block.no-workspace',
  'restart-pending': 'sidebar.relocate.block.restart-pending',
  running: 'sidebar.relocate.block.running',
  terminal: 'sidebar.relocate.block.terminal',
  delegation: 'sidebar.relocate.block.delegation',
  apply: 'sidebar.relocate.block.apply',
  restore: 'sidebar.relocate.block.restore',
  'worktree-busy': 'sidebar.relocate.block.worktree-busy',
  'schedule-precheck': 'sidebar.relocate.block.schedule-precheck',
  'pr-create': 'sidebar.relocate.block.pr-create',
  'old-alive-worktrees': 'sidebar.relocate.block.old-alive-worktrees',
  'source-read': 'sidebar.relocate.block.source-read',
  'github-read': 'sidebar.relocate.block.github-read',
} as const satisfies Record<RelocateBlockCode, string>;

const COUNT_KEYS = {
  sessions: 'sidebar.relocate.count.sessions',
  sessionFolders: 'sidebar.relocate.count.sessionFolders',
  worktrees: 'sidebar.relocate.count.worktrees',
  schedules: 'sidebar.relocate.count.schedules',
  sources: 'sidebar.relocate.count.sources',
  browserKeys: 'sidebar.relocate.count.browserKeys',
  checkpoints: 'sidebar.relocate.count.checkpoints',
  delegations: 'sidebar.relocate.count.delegations',
  githubPrs: 'sidebar.relocate.count.githubPrs',
  ruleTargets: 'sidebar.relocate.count.ruleTargets',
  extraFolders: 'sidebar.relocate.count.extraFolders',
} as const satisfies Record<keyof RelocateCounts, string>;

/** Shared context and More menu label and disabled reason. Read memory only, synchronously. */
export const relocateMenuLabel = (): string => sidebarText('sidebar.relocate.menu');
export function relocateMenuBlock(): string | undefined { return inputOpen() ? undefined : inputBlockReason(); }

/** Leading missing folder text. The locate button has separate visible and accessible labels. */
export const relocateMissingText = (): string => sidebarText('sidebar.relocate.missing');
export const relocateLocateText = (): string => sidebarText('sidebar.relocate.locate');
export const relocateLocateAria = (name: string): string => sidebarText('sidebar.relocate.locateAria', { name });

function blockedNow(): boolean {
  if (!metadataBlocked()) return false;
  toast(sidebarText(app.backendUnavailable ? 'sidebar.projects.blocked.offline' : 'sidebar.projects.blocked.busy'), 3500);
  return true;
}

/** Build confirmation content from the preview, one row per nonzero count. */
export function planContent(plan: RelocatePlan): HTMLElement {
  const box = node('div', 'relocate-lines');
  const line = (text: string, className = '') => { box.append(node('div', className, text)); };
  // For renames show old and new names first.
  if (plan.rename) line(sidebarText('sidebar.projectRename.confirm.names', { from: plan.rename.fromName, to: plan.rename.toName }));
  line(sidebarText('sidebar.relocate.confirm.from', { path: plan.from }));
  line(sidebarText('sidebar.relocate.confirm.to', { path: plan.to }));
  if (plan.blocks.length) {
    box.classList.add('relocate-blocked');
    line(sidebarText('sidebar.relocate.confirm.blockedHeading'), 'relocate-head');
    for (const block of plan.blocks) {
      line(sidebarText(BLOCK_KEYS[block.code]));
      if (block.sessionIds?.length) line(sidebarText('sidebar.relocate.confirm.blockedChats', { n: block.sessionIds.length }));
      if (block.path) line(block.path);
    }
    return box;
  }
  const changed = (Object.keys(COUNT_KEYS) as Array<keyof RelocateCounts>).filter(key => plan.counts[key] > 0);
  line(sidebarText('sidebar.relocate.confirm.followHeading'), 'relocate-head');
  if (changed.length) for (const key of changed) line(sidebarText(COUNT_KEYS[key], { n: plan.counts[key] }));
  else line(sidebarText('sidebar.relocate.confirm.nothingElse'));
  if (plan.oldExists && !plan.rename) line(sidebarText('sidebar.relocate.confirm.oldExists'));
  if (plan.unmanagedWorktrees.length) {
    line(sidebarText('sidebar.relocate.confirm.unmanaged'), 'relocate-head');
    for (const item of plan.unmanagedWorktrees) line(item.path);
  }
  if (plan.unmanagedUnknown.length) {
    line(sidebarText('sidebar.relocate.confirm.unmanagedUnknown'), 'relocate-head');
    for (const path of plan.unmanagedUnknown) line(path);
  }
  return box;
}

/**
 * Start relocation unless already active for this project.
 * Cancellation changes nothing. Notify on failure using backend wire text.
 */
export async function startProjectRelocate(project: Project): Promise<void> {
  if (running.has(project.id)) { toast(sidebarText('sidebar.relocate.busyToast'), 2500); return; }
  if (!inputOpen()) { toast(inputBlockReason(), 4000); return; }
  if (blockedNow()) return;
  running.add(project.id);
  try {
    // Choose a folder via host-folder.ts using the OS picker locally or host browsing in connected and web windows.
    let path: string | null = null;
    try { path = await chooseFolder('project', sidebarText('sidebar.relocate.pickHeading'), sidebarText('sidebar.relocate.pickHint')); }
    catch (reason) { toast(sidebarText('sidebar.projects.pickFailed', { reason: messageOf(reason) })); return; }
    if (!path) return;
    if (blockedNow()) return;

    // Reuse projects.ts registration controls and order. Check broad scope first, otherwise trust outside the working folder.
    const scope = await confirmBroadFolder(path, { purpose: 'relocate' });
    if (scope === 'no' || blockedNow()) return;
    let broad = scope === 'yes';
    const trust = broad || outsideRoot(path);
    if (!broad && trust && (!await confirmTrust(path, false, 'relocate') || blockedNow())) return;
    const flags = (withBroad: boolean) => ({ ...(trust || withBroad ? { trust: true as const } : {}), ...(withBroad ? { broad: true as const } : {}) });

    // Preview with the registration fallback for undetected broad scope. On rejection ask once and retry.
    // contracts.ts lacks a relocate-project request overload and infers Snapshot, so check kind for the actual shape.
    const preview = (withBroad: boolean) => window.lair.request({ kind: 'relocate-project', projectId: project.id, path: path!, dryRun: true, ...flags(withBroad) }) as unknown as Promise<RelocatePlan>;
    let plan: RelocatePlan;
    try {
      plan = await preview(broad).catch(reason => retryOnBroadRefusal(reason, path!, { purpose: 'relocate' }, () => { broad = true; return preview(true); }));
    } catch (reason) { toast(`${sidebarText('sidebar.relocate.planFailed')} ${messageOf(reason)}`, 6000); return; }
    if (!plan || plan.kind !== 'relocate-plan') { toast(sidebarText('sidebar.relocate.planFailed'), 6000); return; }

    // Use the same confirmDialog as deregistration. Offer only Close if blocked.
    const blockedPlan = plan.blocks.length > 0;
    const yes = await confirmDialog({
      title: sidebarText('sidebar.relocate.confirm.title'),
      body: sidebarText('sidebar.relocate.confirm.intro', { name: project.name }),
      confirmLabel: sidebarText('sidebar.relocate.confirm.apply'),
      cancelLabel: sidebarText('sidebar.relocate.confirm.close'),
      defaultCancel: blockedPlan,
      content: planContent(plan),
    });
    if (!yes || blockedPlan || blockedNow()) return;

    // Commit with the preview's current path and plan ID. Refresh and apply state as usual on success.
    setBusy('metadataBusy', true); scheduleRender();
    try {
      await window.lair.request({ kind: 'relocate-project', projectId: project.id, path: plan.to, expectFrom: plan.from, planId: plan.planId, ...flags(broad) });
      toast(sidebarText('sidebar.relocate.done', { name: project.name, path: plan.to }), 4000);
    } catch (reason) {
      toast(`${sidebarText('sidebar.relocate.failed')} ${messageOf(reason)}`, 7000);
    } finally {
      try { await refreshAllAndWait(); } finally { setBusy('metadataBusy', false); scheduleRender(); }
    }
  } finally { running.delete(project.id); }
}
