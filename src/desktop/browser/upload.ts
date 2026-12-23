import { basename } from 'node:path';
import type { WebContents } from 'electron';
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserActionRisk } from '../../shared/browser-origins';
import type { BrowserAction, BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';
import type { ChooserCtx, ChooserEvent, ChooserLease, FileChooserPort, HeldChooser } from './file-chooser';
import type { FrameRef } from './frames';
import { uploadCopies } from './upload-copies';

/**
 * Handle browser_upload for preview tabs.
 * Use DOM.setFileInputFiles directly for file refs. For chooser buttons, intercept the chooser, click the button and populate the resulting input.
 * Apply gateUpload to both paths for nonlocal top or target frame origins. Inject only required functions.
 */

export interface UploadTab {
  info: { id: string };
  doc: number;
  view: { webContents: Pick<WebContents, 'getURL' | 'isDestroyed' | 'on' | 'off'> };
}
export interface UploadContext extends ChooserCtx {
  language: BrowserCall['language'];
  acted: boolean;
}
export interface UploadRef { backendNodeId: number; frame?: FrameRef }
type UploadAction = Extract<BrowserAction, { op: 'upload' }>;

/** Time to wait for the chooser after clicking. */
const CHOOSER_WAIT_MS = 3000;

export interface AgentUploadDeps<T extends UploadTab, C extends UploadContext, R extends UploadRef> {
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
  refEntry(tab: T, ref: string): R | null;
  callOnRef(tab: T, ctx: C, target: R, fn: string, args?: unknown[]): Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
  cdpAt(tab: T, ctx: C, entry: R, method: string, params?: Record<string, unknown>): Promise<unknown>;
  finish(call: BrowserCall, tab: T, ctx: C, options: { startUrl: string; timedOut: boolean; done: string; navigated: string }): BrowserResult;
  settle(tab: T, ctx: C): Promise<boolean>;
  /** gateUpload in risk-gate.ts returns null to proceed or a needs-approval or stale result to return. */
  gateUpload(call: BrowserCall, tab: T, ctx: C, entry: R, files: readonly string[], meta: UploadAction['meta'], button: boolean): Promise<BrowserResult | null>;
  /** Check only external button click risks via buttonClickRisks in risk-gate.ts. Return null locally. */
  buttonRisks(tab: T, ctx: C, entry: R): Promise<BrowserActionRisk[] | null>;
  chooser: FileChooserPort<T>;
  /** Resolve ref clicks with scrolling, pointer movement and occlusion checks. Skip the click gate. */
  aimAt(call: BrowserCall, tab: T, ctx: C, ref: string | undefined, selector: string | undefined): Promise<{ x: number; y: number } | BrowserResult>;
  input(tab: T, ctx: C, method: 'Input.dispatchMouseEvent', params: Record<string, unknown>): Promise<void>;
  clip(text: string): string;
  /** Function source for reading element kind. */
  KIND_SCRIPT: string;
}

export function createAgentUpload<T extends UploadTab, C extends UploadContext, R extends UploadRef>(deps: AgentUploadDeps<T, C, R>) {
  const { pageResult, refEntry, callOnRef, cdpAt, finish, settle, gateUpload, buttonRisks, chooser, aimAt, input, clip, KIND_SCRIPT } = deps;

  const refuse = (call: BrowserCall, tab: T, ctx: C, body: { ko: string; en: string }): BrowserResult => pageResult(call, tab, ctx, 'refused', engineText(body, ctx.language));
  const stale = (call: BrowserCall, tab: T, ctx: C): BrowserResult => pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
  const withNote = (out: BrowserResult, note: string): BrowserResult => note ? { ...out, text: clip(out.text + note) } : out;

  async function uploadTab(call: BrowserCall, tab: T, ctx: C, action: UploadAction): Promise<BrowserResult> {
    const files = Array.isArray(action.files) ? action.files.filter((file): file is string => typeof file === 'string' && file.length > 0) : [];
    if (!files.length) return refuse(call, tab, ctx, RT.uploadNoFiles);
    const meta = Array.isArray(action.meta) ? action.meta : undefined;
    const doc = tab.doc;
    // Consume or discard the tab's previous event on every path.
    const stored = chooser.take(tab);
    const entry = refEntry(tab, action.ref);
    if (!entry) return stale(call, tab, ctx);
    const info = await callOnRef(tab, ctx, entry, KIND_SCRIPT);
    if (!info || info.kind === 'gone') return stale(call, tab, ctx);
    const names = files.map(file => basename(file)).join(', ').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
    if (info.kind === 'file') {
      if (files.length > 1 && info.multiple !== true) return refuse(call, tab, ctx, RT.uploadSingle);
      if (info.locked === true) return refuse(call, tab, ctx, RT.uploadDisabled);
      const held = await gateUpload(call, tab, ctx, entry, files, meta, false);
      if (held) return held;
      // Recheck document generation and ref immediately before execution.
      if (tab.doc !== doc || !refEntry(tab, action.ref)) return stale(call, tab, ctx);
      const startUrl = tab.view.webContents.getURL();
      ctx.acted = true;
      await setFiles(tab, ctx, entry, files);
      return finish(call, tab, ctx, { startUrl, timedOut: await settle(tab, ctx), done: engineText(RT.uploadDone, ctx.language)(names), navigated: engineText(RT.uploadNavigated, ctx.language) });
    }
    if (info.kind !== 'other') return refuse(call, tab, ctx, RT.uploadNotFileInput);
    // For external buttons with click risks or failed inspection, prompt before clicking. For ordinary buttons, inspect the chooser first.
    const clickRisks: BrowserActionRisk[] | null = await buttonRisks(tab, ctx, entry);
    // Reuse an approval-bound event without clicking again only for the same tab, document and button.
    const reuse = stored !== null && action.grant !== undefined && stored.token === action.grant && sameButton(stored, entry, doc);
    // Even without a bound event, validate and consume approval before clicking to avoid leaving a token after early rejection.
    const gatedFirst = !reuse && ((clickRisks !== null && clickRisks.length > 0) || action.grant !== undefined);
    if (gatedFirst) {
      const first = await gateUpload(call, tab, ctx, entry, files, meta, true);
      if (first) return first;
      if (tab.doc !== doc || !refEntry(tab, action.ref)) return stale(call, tab, ctx);
    }
    const startUrl = tab.view.webContents.getURL();
    // On approval retry, use the saved chooser input for the same tab, document and button without another click.
    if (reuse) {
      const first = await gateUpload(call, tab, ctx, entry, files, meta, true);
      if (first) return first;
      if (tab.doc !== doc || !refEntry(tab, action.ref)) return stale(call, tab, ctx);
      const checked = await checkEvent(call, tab, ctx, entry, stored.event, files, doc);
      if ('refusal' in checked) return checked.refusal;
      ctx.acted = true;
      await setFiles(tab, ctx, checked.target, files);
      return finish(call, tab, ctx, { startUrl, timedOut: await settle(tab, ctx), done: engineText(RT.uploadDone, ctx.language)(names), navigated: engineText(RT.uploadNavigated, ctx.language) });
    }
    // Intercept only the button session (frame session when framed). Disable after assignment before settle, including failure or abort.
    const lease = await chooser.arm(tab, ctx, [entry.frame?.sessionId]);
    if (!lease) return refuse(call, tab, ctx, RT.uploadInterceptFailed);
    let refusal: BrowserResult | null = null;
    let closed: { ok: boolean } = { ok: true };
    try {
      const caught = await catchChooser(call, tab, ctx, action, lease);
      if ('kind' in caught) refusal = caught;
      else {
        const checked = await checkEvent(call, tab, ctx, entry, caught, files, doc);
        if ('refusal' in checked) refusal = checked.refusal;
        else {
          const held = gatedFirst ? null : await gateUpload(call, tab, ctx, entry, files, meta, true);
          if (held) {
            // Retain the chooser event while awaiting approval so retries avoid another click.
            // Bind the event to this approval token to prevent reuse by other calls.
            const token = held.outcome === 'needs-approval' ? held.risk?.token : undefined;
            if (token) chooser.keep(tab, { token, doc, buttonNodeId: entry.backendNodeId, buttonSessionId: entry.frame?.sessionId ?? '', buttonFrameId: entry.frame?.frameId ?? '', event: caught });
            refusal = held;
          } else if (tab.doc !== doc || !refEntry(tab, action.ref)) refusal = stale(call, tab, ctx);
          else await setFiles(tab, ctx, checked.target, files);
        }
      }
    } finally { closed = await lease.release(); }
    const note = closed.ok ? '' : engineText(RT.chooserOffFailed, ctx.language);
    if (refusal) return withNote(refusal, note);
    return withNote(finish(call, tab, ctx, { startUrl, timedOut: await settle(tab, ctx), done: engineText(RT.uploadDone, ctx.language)(names), navigated: engineText(RT.uploadNavigated, ctx.language) }), note);
  }

  /**
   * Keep assigned copies until tab closure or main document replacement (navigation or reload). Retain them across pushState and fragment changes.
   * Register before assignment because even a dialog or timeout result may leave files in the input.
   */
  async function setFiles(tab: T, ctx: C, target: R, files: readonly string[]): Promise<void> {
    const contents = tab.view.webContents;
    // Register first and retain until tab release. Cancellation or a lost response can leave assignment status unknown.
    uploadCopies.hold(tab.info.id, files, release => {
      // Release immediately if the tab disappeared during assignment.
      if (!contents || contents.isDestroyed()) { release(); return () => undefined; }
      // did-navigate signals main document replacement, so the form is gone. Same-document navigation uses did-navigate-in-page.
      contents.on('destroyed', release);
      contents.on('did-navigate', release);
      return () => {
        if (contents.isDestroyed()) return;
        contents.off('destroyed', release);
        contents.off('did-navigate', release);
      };
    });
    await cdpAt(tab, ctx, target, 'DOM.setFileInputFiles', { files: [...files], backendNodeId: target.backendNodeId });
  }

  /** Does the saved event match this button's node ID, frame and document generation? */
  function sameButton(held: HeldChooser, entry: R, doc: number): boolean {
    return held.doc === doc && held.buttonNodeId === entry.backendNodeId && held.buttonSessionId === (entry.frame?.sessionId ?? '') && held.buttonFrameId === (entry.frame?.frameId ?? '');
  }

  /** With interception active, register before clicking and await the chooser for 3 s. Return a rejection on failure. The caller disables interception. */
  async function catchChooser(call: BrowserCall, tab: T, ctx: C, action: UploadAction, lease: ChooserLease): Promise<ChooserEvent | BrowserResult> {
    const wait = lease.expect();
    const aimed = await aimAt(call, tab, ctx, action.ref, undefined);
    if ('kind' in aimed) return aimed;
    ctx.acted = true;
    await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: aimed.x, y: aimed.y, button: 'left', clickCount: 1 });
    await input(tab, ctx, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: aimed.x, y: aimed.y, button: 'left', clickCount: 1 });
    const event = await wait(CHOOSER_WAIT_MS);
    return event ?? refuse(call, tab, ctx, RT.uploadChooserClosed);
  }

  /** Check frame, document generation, file input node, chooser mode, file count, disabled and multiple. Return the assignment target or a rejection. */
  async function checkEvent(call: BrowserCall, tab: T, ctx: C, entry: R, event: ChooserEvent, files: readonly string[], doc: number): Promise<{ target: R } | { refusal: BrowserResult }> {
    // Reject events from another frame or session or after a document change.
    if (!chooser.owns(tab, entry, event) || event.doc !== doc || tab.doc !== doc) return { refusal: refuse(call, tab, ctx, RT.uploadChooserOtherFrame) };
    if (event.backendNodeId === undefined) return { refusal: refuse(call, tab, ctx, RT.uploadChooserNoNode) };
    if (event.mode === 'selectSingle' && files.length > 1) return { refusal: refuse(call, tab, ctx, RT.uploadSingle) };
    // Recheck that the event node in the button session is an enabled file input supporting the requested file count.
    const target = { ...entry, backendNodeId: event.backendNodeId };
    const node = await callOnRef(tab, ctx, target, KIND_SCRIPT);
    if (!node || node.kind !== 'file') return { refusal: refuse(call, tab, ctx, RT.uploadChooserNotFile) };
    if (node.locked === true) return { refusal: refuse(call, tab, ctx, RT.uploadDisabled) };
    if (files.length > 1 && node.multiple !== true) return { refusal: refuse(call, tab, ctx, RT.uploadSingle) };
    if (tab.doc !== doc || !chooser.owns(tab, entry, event)) return { refusal: stale(call, tab, ctx) };
    return { target };
  }

  return { uploadTab };
}
