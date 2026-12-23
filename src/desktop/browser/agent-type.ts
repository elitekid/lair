import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserAction, BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';
import type { FrameRef } from './frames';
import { NAMED_KEYS } from './keys';

/**
 * Handle browser_type.
 * Replace field contents with ref or insert at the focused cursor without ref. Paste uses ClipboardEvent only and leaves the OS clipboard untouched.
 * Accept only required functions without tab manager or settings.
 */

export interface TypeContext {
  language: BrowserCall['language'];
  acted: boolean;
  note: { name?: unknown };
}
export interface TypeRef { backendNodeId: number; frame?: FrameRef }
type TypeAction = Extract<BrowserAction, { op: 'type' }>;

export interface AgentTypeDeps<T, C extends TypeContext, R extends TypeRef> {
  refEntry(tab: T, ref: string): R | null;
  cdpAt(tab: T, ctx: C, entry: R, method: string, params?: Record<string, unknown>): Promise<unknown>;
  callOnRef(tab: T, ctx: C, target: R, fn: string, args?: unknown[]): Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
  evalIso(tab: T, ctx: C, expression: string): Promise<unknown>;
  focusInFrame(tab: T, ctx: C): Promise<boolean>;
  /** Verify focus immediately before sending text. Return refusal text or null to allow. Also used by fill. */
  focusGuard(tab: T, ctx: C, target: R | null): Promise<string | null>;
  keyStroke(tab: T, ctx: C, spec: { key: string; code: string; vk: number; text?: string; modifiers?: number; commands?: string[] }): Promise<void>;
  input(tab: T, ctx: C, method: 'Input.insertText', params: { text: string }): Promise<void>;
  nameWithin(tab: T, ctx: C, backendNodeId: number | undefined): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  topNodeOf(entry: R | null): number | undefined;
  glowNode(tab: T, backendNodeId: number): void;
  /** Whether to propagate errors such as cancellation or timeout unchanged. */
  isFatal(error: unknown): boolean;
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
}

/** Isolated-world global holding the focus target. */
const SLOT = 'lair.agent.typeTarget';

/**
 * Function source taking element, text and html. Dispatch paste and return handled for defaultPrevented and inserted for fallback insertHTML.
 * Include text/html when available and use HTML textContent as plain text if text is empty.
 * For unhandled HTML paste in editable content use same-world insertHTML. Leave text inputs and textareas unchanged.
 */
const PASTE_EVENT = `(element, text, html) => {
    const plain = text || (html ? (new DOMParser().parseFromString(html, 'text/html').body.textContent || '') : '');
    const data = new DataTransfer();
    data.setData('text/plain', plain);
    if (html) data.setData('text/html', html);
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data });
    element.dispatchEvent(event);
    if (event.defaultPrevented) return { handled: true, inserted: false };
    if (html && element.isContentEditable === true) return { handled: false, inserted: document.execCommand('insertHTML', false, html) === true };
    return { handled: false, inserted: false };
  }`;

/** Input types supported by fill and those using element setters (date and time). */
export const FILL_TEXT_TYPES = new Set(['text', 'email', 'search', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'month', 'week', 'password', 'textarea', '']);
export const FILL_SETTER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
/** Function source checking whether this target has focus. Returns {same}. */
export const FOCUS_SCRIPT = `function () {
    const a = document.activeElement;
    if (!a || a === document.body) return { same: false };
    const same = a === this || (this.contains(a) && Boolean(a.isContentEditable));
    return { same };
  }`;

/**
 * Identify editor candidates from accessibility attributes. Require focusable and editable richtext or plaintext for editor. Flag richtext separately.
 * The caller aware of SKIPPED_ROLES determines the display role (textbox).
 */
export function editCandidate(properties: ReadonlyArray<{ name?: unknown; value?: { value?: unknown } }> | undefined): { editor: boolean; richtext: boolean; focusable: boolean } {
  let editable = '';
  let focusable = false;
  for (const property of properties ?? []) {
    if (property.name === 'editable') editable = String(property.value?.value);
    else if (property.name === 'focusable') focusable = property.value?.value === true;
  }
  const editor = (editable === 'richtext' || editable === 'plaintext') && focusable;
  return { editor, richtext: editor && editable === 'richtext', focusable };
}

/**
 * Isolated-world focus handling. 'pick' retains the target, 'check' verifies focus and releases it, and 'paste' also dispatches paste.
 * Follow document.activeElement into open shadowRoot.activeElement as in risk checks.
 * Accept text inputs, textareas and editable content only. Editable content requires a selection inside an editable area.
 */
const TARGET_SCRIPT = `function (mode, text, html) {
  const slot = Symbol.for(${JSON.stringify(SLOT)});
  const root = globalThis;
  const pasteEvent = ${PASTE_EVENT};
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (mode !== 'pick') {
    const held = root[slot];
    delete root[slot];
    if (!held || a !== held || !held.isConnected) return { same: false, handled: false };
    if (mode === 'paste') return { same: true, ...pasteEvent(held, text, html) };
    return { same: true, handled: false };
  }
  delete root[slot];
  if (!a || a === document.body) return { ok: false };
  const kind = ((a.getAttribute && a.getAttribute('type')) || '').toLowerCase();
  const field = (a.tagName === 'INPUT' && ['', 'text', 'email', 'search', 'tel', 'url', 'number', 'password'].includes(kind)) || a.tagName === 'TEXTAREA';
  if (!field) {
    if (a.isContentEditable !== true) return { ok: false };
    const where = a.getRootNode();
    const selection = typeof where.getSelection === 'function' ? where.getSelection() : getSelection();
    const anchor = selection && selection.anchorNode;
    const anchorElement = anchor ? (anchor.nodeType === 1 ? anchor : anchor.parentElement) : null;
    if (!anchor || !a.contains(anchor) || !anchorElement || anchorElement.isContentEditable !== true) return { ok: false };
  }
  root[slot] = a;
  return { ok: true };
}`;

/** Dispatch paste on the ref element (this). */
const PASTE_SCRIPT = `function (text, html) {
  const pasteEvent = ${PASTE_EVENT};
  return pasteEvent(this, text, html);
}`;

export function createAgentType<T, C extends TypeContext, R extends TypeRef>(deps: AgentTypeDeps<T, C, R>) {
  const { refEntry, cdpAt, callOnRef, evalIso, focusInFrame, focusGuard, keyStroke, input, nameWithin, topNodeOf, glowNode, isFatal, pageResult } = deps;

  const targetCall = (mode: 'pick' | 'check' | 'paste', text: string, html?: string): string => `(${TARGET_SCRIPT}).call(document, ${JSON.stringify(mode)}, ${JSON.stringify(text)}, ${JSON.stringify(html ?? '')})`;
  const pasted = (seen: { handled?: boolean; inserted?: boolean } | null | undefined, ctx: C): string => engineText(seen?.inserted === true ? RT.pasteInserted : seen?.handled === true ? RT.pasteHandled : RT.pasteUnhandled, ctx.language);

  /** Without ref insert at the focused cursor without changing selection. */
  async function typeAtFocus(call: BrowserCall, tab: T, ctx: C, action: TypeAction, stable: (done: string, navigated: string) => Promise<BrowserResult>): Promise<BrowserResult> {
    const refuse = (body: string): BrowserResult => pageResult(call, tab, ctx, 'refused', body);
    if (action.submit) return refuse(engineText(RT.typeNoSubmitWithoutRef, ctx.language));
    if (!action.text && !action.html) return refuse(engineText(RT.typeEmptyWithoutRef, ctx.language));
    if (await focusInFrame(tab, ctx)) return refuse(engineText(RT.frameNoOperate, ctx.language));
    const picked = await evalIso(tab, ctx, targetCall('pick', '')) as { ok?: boolean } | null;
    if (!picked?.ok) return refuse(engineText(RT.noFocusField, ctx.language));
    ctx.acted = true;
    const seen = await evalIso(tab, ctx, targetCall(action.paste ? 'paste' : 'check', action.text, action.html)) as { same?: boolean; handled?: boolean; inserted?: boolean } | null;
    if (!seen || seen.same !== true) return refuse(engineText(RT.focusMoved, ctx.language));
    if (action.paste) return stable(pasted(seen, ctx), engineText(RT.typeNavigated, ctx.language));
    await input(tab, ctx, 'Input.insertText', { text: action.text });
    return stable(engineText(RT.sentCheck, ctx.language), engineText(RT.typeNavigated, ctx.language));
  }

  /** browser_type uses perform's stable helper to await stability after sending and build the result. */
  async function typeTab(call: BrowserCall, tab: T, ctx: C, action: TypeAction, stable: (done: string, navigated: string) => Promise<BrowserResult>): Promise<BrowserResult> {
    if (action.paste && !action.text && !action.html) return pageResult(call, tab, ctx, 'refused', engineText(RT.pasteEmpty, ctx.language));
    if (action.ref === undefined) return typeAtFocus(call, tab, ctx, action, stable);
    const entry = refEntry(tab, action.ref);
    if (!entry) return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
    ctx.note.name = await nameWithin(tab, ctx, topNodeOf(entry));
    try { await cdpAt(tab, ctx, entry, 'DOM.focus', { backendNodeId: entry.backendNodeId }); } catch (error) {
      if (isFatal(error)) throw error;
      return pageResult(call, tab, ctx, 'stale', engineText(RT.staleRef, ctx.language));
    }
    // For frame targets send keys only when the frame's activeElement matches. Otherwise reject focus inside frames.
    if (entry.frame) {
      if ((await callOnRef(tab, ctx, entry, FOCUS_SCRIPT))?.same !== true) return pageResult(call, tab, ctx, 'refused', engineText(RT.focusMoved, ctx.language));
    } else if (await focusInFrame(tab, ctx)) return pageResult(call, tab, ctx, 'refused', engineText(RT.frameNoOperate, ctx.language));
    const moved = await focusGuard(tab, ctx, entry);
    if (moved) return pageResult(call, tab, ctx, 'refused', moved);
    ctx.acted = true;
    const typeNode = topNodeOf(entry);
    if (typeNode !== undefined) glowNode(tab, typeNode);
    await keyStroke(tab, ctx, { key: 'a', code: 'KeyA', vk: 65, modifiers: process.platform === 'darwin' ? 4 : 2, commands: ['selectAll'] });
    let done: string = engineText(RT.sentCheck, ctx.language);
    if (action.text || action.html) {
      const again = await focusGuard(tab, ctx, entry);
      if (again) return pageResult(call, tab, ctx, 'refused', again);
      if (action.paste) done = pasted(await callOnRef(tab, ctx, entry, PASTE_SCRIPT, [action.text, action.html ?? '']), ctx);
      else await input(tab, ctx, 'Input.insertText', { text: action.text });
    } else await keyStroke(tab, ctx, NAMED_KEYS.delete!);
    if (action.submit) await keyStroke(tab, ctx, NAMED_KEYS.enter!);
    return stable(done, engineText(RT.typeNavigated, ctx.language));
  }

  return { typeTab };
}
