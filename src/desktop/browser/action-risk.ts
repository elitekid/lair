import { redactSecretText } from './secret-guard';
import { BROWSER_ACTION_RISKS, BROWSER_RISK_MODE_DEFAULTS, type BrowserActionRisk, type BrowserRiskModes } from '../../shared/browser-origins';
import type { BrowserAction, BrowserCall, BrowserRisk } from '../../shared/preview-agent';
import { parseKey } from './keys';
import { browserNative } from './library-native';

/**
 * In-page target reader for Runtime.callFunctionOn functionDeclaration or (source).call(target, mode, x, y).
 * Run only in the main frame's isolated world. 'self' uses this element. 'point' and 'focus' use this document's elementFromPoint(x,y) and focused element respectively.
 * Links retain their own dest inside forms. Keep query-inclusive destKey for signatures only, off approval cards.
 */
export const RISK_INSPECT_FUNCTION = `function (mode, x, y) {
  var clean = function (value, max) { return String(value == null ? '' : value).slice(0, max * 4).replace(/\\s+/g, ' ').trim().slice(0, max).replace(/[\\uD800-\\uDBFF]$/, ''); };
  try {
    var doc = this.nodeType === 9 ? this : this.ownerDocument;
    var win = doc.defaultView;
    var deep = function (node, pick) {
      for (var depth = 0; node && depth < 20 && node.shadowRoot; depth++) {
        var inner = pick(node.shadowRoot);
        if (!inner || inner === node) break;
        node = inner;
      }
      return node;
    };
    var el = null;
    if (mode === 'point') el = deep(doc.elementFromPoint(x, y), function (root) { return root.elementFromPoint(x, y); });
    else if (mode === 'focus') {
      el = deep(doc.activeElement, function (root) { return root.activeElement; });
      if (el === doc.body || el === doc.documentElement) el = null;
    } else el = this;
    if (!el || el.nodeType !== 1) return mode === 'focus' ? { ok: true, empty: true } : { ok: false, why: 'none' };
    if (mode === 'point' && el.closest) {
      var host = el.closest('a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=switch],label,[onclick]');
      if (host) el = host;
    }
    if (el.tagName === 'LABEL' && el.control) el = el.control;
    var attr = function (node, name) { return node.getAttribute ? node.getAttribute(name) : null; };
    var tag = el.tagName.toLowerCase();
    var type = String(el.type || '').toLowerCase();
    var roleAttr = clean(attr(el, 'role'), 40).toLowerCase();
    var role = roleAttr || (tag === 'a' && attr(el, 'href') !== null ? 'link' : tag === 'button' || tag === 'summary' ? 'button' : tag === 'select' ? 'combobox' : tag === 'textarea' ? 'textbox'
      : tag === 'input' ? (/^(button|submit|reset|image)$/.test(type) ? 'button' : type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : type === 'search' ? 'searchbox' : 'textbox') : '');
    var form = el.form || (el.closest ? el.closest('form') : null);
    var textOf = function (node) { return clean(node ? node.textContent : '', 120); };
    var labelled = function (node) {
      var ids = attr(node, 'aria-labelledby');
      return ids ? clean(ids.split(/\\s+/).map(function (id) { var ref = doc.getElementById(id); return ref ? textOf(ref) : ''; }).join(' '), 120) : '';
    };
    var name = clean(attr(el, 'aria-label'), 120) || labelled(el);
    if (!name && tag === 'input') {
      if (/^(submit|button|reset)$/.test(type)) name = clean(el.value, 120);
      else if (type === 'image') name = clean(attr(el, 'alt') || el.value, 120);
    }
    if (!name && el.labels && el.labels.length) name = textOf(el.labels[0]);
    if (!name && tag !== 'input' && tag !== 'textarea' && tag !== 'select') name = textOf(el);
    if (!name && el.querySelector) {
      var inside = el.querySelector('img[alt],[aria-label],svg title');
      if (inside) name = clean(attr(inside, 'alt') || attr(inside, 'aria-label') || inside.textContent, 120);
    }
    if (!name) name = clean(attr(el, 'title') || attr(el, 'placeholder') || attr(el, 'alt'), 120);
    var submitControl = Boolean(form) && ((tag === 'button' && (type === '' || type === 'submit')) || (tag === 'input' && (type === 'submit' || type === 'image')));
    var parse = function (raw) {
      try {
        var url = new URL(raw, doc.baseURI);
        return /^https?:$/.test(url.protocol) ? { origin: url.origin, dest: url.origin + url.pathname } : { origin: '', dest: '' };
      } catch (error) { return { origin: '', dest: '' }; }
    };
    var method = 'get';
    var formOrigin = '';
    var dest = '';
    if (form) {
      method = clean((submitControl ? attr(el, 'formmethod') : null) || attr(form, 'method') || 'get', 10).toLowerCase();
      var target = parse((submitControl ? attr(el, 'formaction') : null) || attr(form, 'action') || win.location.href);
      formOrigin = target.origin;
      dest = target.dest;
    }
    var destKey = '';
    if (tag === 'a') {
      var href = attr(el, 'href') || '';
      dest = parse(href).dest;
      try { destKey = new URL(href, doc.baseURI).href.slice(0, 300); } catch (error) { destKey = ''; }
    } else if (form) {
      try { destKey = new URL((submitControl ? attr(el, 'formaction') : null) || attr(form, 'action') || win.location.href, doc.baseURI).href.slice(0, 300); } catch (error) { destKey = ''; }
    }
    var dialog = el.closest ? el.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]') : null;
    var parts = [];
    if (dialog) {
      var title = clean(attr(dialog, 'aria-label'), 120) || labelled(dialog);
      if (!title) { var heading = dialog.querySelector('h1,h2,h3,[role=heading]'); if (heading) title = textOf(heading); }
      if (title) parts.push(title);
    }
    if (form) {
      var legend = form.querySelector('legend');
      var formTitle = clean(attr(form, 'aria-label'), 120) || (legend ? textOf(legend) : '');
      if (formTitle) parts.push(formTitle);
    }
    parts.push(clean(doc.title, 120));
    var words = clean(attr(el, 'autocomplete'), 100).toLowerCase().split(' ');
    var box = el.getBoundingClientRect();
    return {
      ok: true, empty: false, tag: tag, role: role, name: name, type: type,
      secret: (tag === 'input' && type === 'password') || words.some(function (w) { return w.indexOf('cc-') === 0 || w === 'current-password' || w === 'new-password' || w === 'one-time-code'; }),
      inForm: Boolean(form), isSubmit: submitControl,
      isButton: tag === 'button' || role === 'button' || (tag === 'input' && /^(button|submit|reset|image)$/.test(type)),
      textual: tag === 'input' && !/^(button|submit|reset|image|checkbox|radio|file|range|color|hidden)$/.test(type),
      method: method, formOrigin: formOrigin, dest: dest, destKey: destKey, inDialog: Boolean(dialog), context: clean(parts.join(' | '), 200),
      isSearch: Boolean((el.closest && el.closest('[role=search],search')) || type === 'search' || roleAttr === 'searchbox' || (form && attr(form, 'role') === 'search')),
      frameUrl: win.location.href, frameOrigin: win.location.origin,
      rect: { x: box.left, y: box.top, w: box.width, h: box.height }, view: { w: win.innerWidth, h: win.innerHeight }
    };
  } catch (error) { return { ok: false, why: 'error' }; }
}`;

/** Evaluate a selector in the isolated world only accepting exactly one match. */
export const riskSelectorExpression = (selector: string): string =>
  `(() => { const list = document.querySelectorAll(${JSON.stringify(selector.slice(0, 1000))}); if (list.length !== 1) return { ok: false, why: 'none' }; return (${RISK_INSPECT_FUNCTION}).call(list[0], 'self'); })()`;
/** Read a same-frame target via elementFromPoint at CSS coordinates. */
export const riskPointExpression = (x: number, y: number): string => `(${RISK_INSPECT_FUNCTION}).call(document, 'point', ${JSON.stringify(x)}, ${JSON.stringify(y)})`;
/** Read the focused element. */
export const riskFocusExpression = (): string => `(${RISK_INSPECT_FUNCTION}).call(document, 'focus')`;

/** Page target facts. empty means no focused element and is safe. */
export interface RiskFacts {
  empty: boolean;
  tag: string; role: string; name: string; type: string; secret: boolean;
  inForm: boolean; isSubmit: boolean; isButton: boolean; textual: boolean;
  method: string; formOrigin: string; dest: string;
  /** Signature destination including query (300 characters). Omit from cards. */
  destKey: string;
  inDialog: boolean; context: string; isSearch: boolean;
  frameUrl: string; frameOrigin: string;
  rect?: { x: number; y: number; w: number; h: number };
  view?: { w: number; h: number };
}

/** ok provides facts, none skips prompting for missing or ambiguous targets rejected by the action itself, and fail indicates uncertainty. */
export type FactsRead = { state: 'ok'; facts: RiskFacts } | { state: 'none' } | { state: 'fail' };

/** Check Enter, NumpadEnter and Space by base key even with modifiers (Control+Enter counts as enter). Otherwise return null. */
export function pressKind(key: string): 'enter' | 'space' | null {
  const base = parseKey(key, false)?.base ?? key.toLowerCase();
  if (base === 'enter' || base === 'numpadenter') return 'enter';
  if (base === 'space') return 'space';
  return null;
}

/** Bound fields must match for one execution. */
export interface RiskTokenRecord {
  /** Execution attempt key (conversation|request|attempt). */
  attempt: string;
  tabId: string;
  doc: number;
  frame: string;
  shareGen: number;
  humanGen: number;
  /** Normalized action excluding grant. */
  action: string;
  target: string;
  /** Comma-separated risk categories. */
  risks: string;
}

export interface RiskTokens {
  issue(record: RiskTokenRecord): string;
  /** Consume on every check. Return true only for a present, unexpired token matching every field. */
  take(token: string, expected: RiskTokenRecord): boolean;
  /** Discard without comparison when the approved call can no longer be inspected. */
  drop(token: string): void;
  hasTab(tabId: string): boolean;
  clear(match: (record: RiskTokenRecord) => boolean): void;
}

type RiskKind = 'click' | 'type' | 'enter' | 'space' | 'upload' | 'uploadButton' | 'dialog';
interface NativeQuery {
  kind: RiskKind; dialogType: string; message: string; extraName: string; origin: string; text: string; validated: boolean;
}
interface NativeDecision {
  state: FactsRead['state']; risks: BrowserActionRisk[]; covered: boolean; signature: string; action: string;
  target?: BrowserRisk['target'] | null; destination: string; rect?: BrowserRisk['rect'] | null; text: string;
}
type NativeFacts = Omit<RiskFacts, 'type' | 'rect' | 'view'> & {
  state: FactsRead['state']; inputType: string; rect?: RiskFacts['rect'] | null; view?: RiskFacts['view'] | null;
};
type ActionField = { key: string; json: string };
interface RiskEntries {
  rkClassifyWords(text: string): BrowserActionRisk[];
  rkReadFacts(raw: string): NativeFacts;
  rkAssess(raw: string, query: NativeQuery, fields: ActionField[], grants: readonly string[], modes: BrowserRiskModes, defaults: BrowserRiskModes): NativeDecision;
  rkGrantsCover(origin: string, risks: readonly BrowserActionRisk[], grants: readonly string[], modes: BrowserRiskModes, defaults: BrowserRiskModes): boolean;
  rkNormalizeAction(fields: ActionField[]): string;
  rkSummarizeText(text: string, secret: boolean): string;
  rkTokens(): object;
  rkIssue(state: object, now: number, token: string, record: RiskTokenRecord, at: number): void;
  rkTake(state: object, now: number, token: string, expected: RiskTokenRecord): boolean;
  rkDrop(state: object, token: string): void;
  rkHasTab(state: object, now: number, tabId: string): boolean;
  rkEntries(state: object): Array<{ token: string; record: RiskTokenRecord }>;
  rkClear(state: object, tokens: string[]): void;
}

const native = () => browserNative<RiskEntries>();

// Only marshal primitive observations. Ignore unrelated properties, cycles and
// page-supplied toJSON methods. Pruv checks the types, limits and geometry.
const observationKeys = ['ok', 'why', 'empty', 'tag', 'role', 'name', 'type', 'secret', 'inForm', 'isSubmit', 'isButton', 'textual',
  'method', 'formOrigin', 'dest', 'destKey', 'inDialog', 'context', 'isSearch', 'frameUrl', 'frameOrigin'];
function observations(value: unknown, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (value && typeof value === 'object') {
    for (const key of keys) {
      const field = (value as Record<string, unknown>)[key];
      if (typeof field === 'string' || typeof field === 'boolean' || typeof field === 'number') out[key] = field;
    }
  }
  return out;
}

function pageJson(raw: unknown): string {
  const page = observations(raw, observationKeys);
  const item = raw as { rect?: unknown; view?: unknown } | null;
  page.rect = observations(item?.rect, ['x', 'y', 'w', 'h']);
  page.view = observations(item?.view, ['w', 'h']);
  return JSON.stringify(page);
}

export function readFacts(raw: unknown): FactsRead {
  const { state, inputType, rect, view, ...rest } = native().rkReadFacts(pageJson(raw));
  if (state !== 'ok') return { state };
  return { state, facts: { ...rest, type: inputType, ...(rect && { rect }), ...(view && { view }) } };
}

// Never pass autoApproveOrigins or undefined values to a string-valued map.
function modeMap(modes?: BrowserRiskModes): BrowserRiskModes {
  const out: BrowserRiskModes = {};
  if (modes) for (const kind of BROWSER_ACTION_RISKS) {
    const mode = modes[kind];
    if (mode != null) out[kind] = mode;
  }
  return out;
}

function actionFields(action: BrowserAction): ActionField[] {
  return Object.entries(action).map(([key, value]) => ({ key, json: value === undefined ? '' : JSON.stringify(value) ?? 'null' }));
}

export function normalizeAction(action: BrowserAction): string {
  return native().rkNormalizeAction(actionFields(action));
}

export function grantsCover(origin: string, risks: readonly BrowserActionRisk[], grants: readonly string[] | undefined, modes: BrowserRiskModes | undefined): boolean {
  return native().rkGrantsCover(origin, risks, grants ?? [], modeMap(modes), BROWSER_RISK_MODE_DEFAULTS);
}

export function classifyWords(text: string): BrowserActionRisk[] {
  return text ? native().rkClassifyWords(text) : [];
}

export function summarizeText(text: string, secret: boolean): string | undefined {
  return native().rkSummarizeText(text, secret) || undefined;
}

type RiskCall = Pick<BrowserCall, 'action' | 'actionGrants' | 'riskModes'>;
interface Assessment {
  kind: RiskKind; raw?: unknown; dialog?: { type: string; message: string }; extraName?: string;
  origin?: string; call?: RiskCall; text?: string;
}

/** One synchronous call per observation. The gate adds frame and node identity before token use. */
export function assessRisk(input: Assessment): NativeDecision {
  return assess(input, false);
}

function assess(input: Assessment, validated: boolean): NativeDecision {
  const { kind, raw, dialog, extraName = '', origin = '', call, text = '' } = input;
  const query = { kind, dialogType: dialog?.type ?? '', message: dialog?.message ?? '', extraName, origin, text, validated };
  const decision = native().rkAssess(dialog ? '' : pageJson(raw), query, call ? actionFields(call.action) : [],
    call?.actionGrants ?? [], modeMap(call?.riskModes), BROWSER_RISK_MODE_DEFAULTS);
  // The original dialog slice, unlike displayed text, can end on a high surrogate.
  if (dialog) decision.signature = decision.signature.slice(0, 'dialog||'.length + dialog.type.length + 200);
  return decision;
}

// Keep the individual helpers for callers that already have validated facts.
function fromFacts(facts: RiskFacts | null, kind: RiskKind = 'click'): NativeDecision {
  return assess({ kind, raw: facts && { ...facts, ok: true } }, true);
}

export function judgeFacts(facts: RiskFacts | null, how: { implicit?: boolean } = {}): BrowserActionRisk[] {
  return fromFacts(facts, how.implicit === true ? 'type' : 'click').risks;
}
export function judgeUpload(facts: RiskFacts | null, button: boolean): BrowserActionRisk[] {
  return fromFacts(facts, button ? 'uploadButton' : 'upload').risks;
}
export function judgePress(facts: RiskFacts | null, kind: 'enter' | 'space'): BrowserActionRisk[] {
  return fromFacts(facts, kind).risks;
}
export function judgeDialog(type: string, message: string): BrowserActionRisk[] {
  return assessRisk({ kind: 'dialog', dialog: { type, message } }).risks;
}
export const targetSignature = (facts: RiskFacts): string => fromFacts(facts).signature;
export const dialogSignature = (type: string, message: string): string => assessRisk({ kind: 'dialog', dialog: { type, message } }).signature;
export function rectRatio(facts: RiskFacts): BrowserRisk['rect'] {
  return fromFacts(facts).rect ?? undefined;
}

type Card = Pick<BrowserRisk, 'op' | 'token' | 'origin' | 'url' | 'dialog'>;
export function buildAssessedRisk(decision: NativeDecision, input: Card, tab?: object): BrowserRisk {
  const { op, token, origin, url, dialog } = input;
  const { risks, target, destination, rect, text } = decision;
  const risk: BrowserRisk = { risks, op, token, origin, url };
  if (target) {
    risk.target = { ...target };
    if (destination) risk.destination = destination;
    if (rect) risk.rect = rect;
  }
  if (text) risk.text = text;
  if (dialog !== undefined) risk.dialog = (tab ? redactSecretText(tab, dialog) : dialog).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  if (tab) {
    if (risk.target) risk.target.name = redactSecretText(tab, risk.target.name);
    for (const key of ['text', 'destination', 'url', 'origin'] as const) {
      const value = risk[key];
      if (value !== undefined) risk[key] = redactSecretText(tab, value);
    }
  }
  return risk;
}

export function buildRisk(input: Card & { risks: BrowserActionRisk[]; facts: RiskFacts | null; text?: string }, tab?: object): BrowserRisk {
  return buildAssessedRisk({ ...fromFacts(input.facts), risks: input.risks, text: input.text ?? '' }, input, tab);
}

export function createRiskTokens(deps: { now(): number; newToken(): string }): RiskTokens {
  // Both callers create their tokens while loading, so the native module waits for the first use.
  let loaded: { api: RiskEntries; state: object } | undefined;
  const held = () => loaded ??= { api: native(), state: native().rkTokens() };
  // Preserve a possible trailing high surrogate in a dialog signature through UTF-8.
  const encode = (record: RiskTokenRecord): RiskTokenRecord => ({ ...record, target: JSON.stringify(record.target) });
  return {
    issue(record) {
      const { api, state } = held();
      const now = deps.now();
      const token = deps.newToken();
      api.rkIssue(state, now, token, encode(record), deps.now());
      return token;
    },
    take(token, expected) {
      const { api, state } = held();
      return api.rkTake(state, deps.now(), token, encode(expected));
    },
    drop(token) { loaded?.api.rkDrop(loaded.state, token); },
    hasTab(tabId) { return loaded ? loaded.api.rkHasTab(loaded.state, deps.now(), tabId) : false; },
    clear(match) {
      if (!loaded) return;
      const { api, state } = loaded;
      const remove: string[] = [];
      try {
        for (const { token, record } of api.rkEntries(state)) {
          record.target = JSON.parse(record.target);
          if (match(record)) remove.push(token);
        }
      } finally {
        if (remove.length) api.rkClear(state, remove);
      }
    },
  };
}
