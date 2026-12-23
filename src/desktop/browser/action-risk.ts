import { redactSecretText } from './secret-guard';
import { BROWSER_ACTION_RISKS, BROWSER_RISK_MODE_DEFAULTS, type BrowserActionRisk, type BrowserRiskModes } from '../../shared/browser-origins';
import type { BrowserAction, BrowserRisk } from '../../shared/preview-agent';
import { parseKey } from './keys';

// Assess risk before external page click, press, type with submit and dialog acceptance.
// Classify page RiskFacts and retain approval tokens. preview-browser.ts supplies facts and functions without tab, window or CDP dependencies.
// Use literal regexes for ko, en, ja and zh. Detection may miss canvas, unlabeled coordinate clicks, custom events, instant sends and page script calls.

const SAFE_ORDER: readonly BrowserActionRisk[] = BROWSER_ACTION_RISKS;

/** Match English keywords at word boundaries and Korean, Japanese and Chinese by substring. */
const WORDS: ReadonlyArray<readonly [BrowserActionRisk, RegExp]> = [
  ['payment', /결제|구매|주문|구독|\b(?:pay(?:ments?)?|purchase|buy|checkout|check out|place (?:an |your )?order|order now|subscribe|subscription|donate)\b|決済|購入|注文|支払|購読|定期購入|支付|付款|结算|結算|购买|購買|下单|下單|订阅|訂閱/i],
  ['delete', /삭제|탈퇴|\b(?:delete|deleting|deactivate|close (?:my |your )?account|remove (?:my |your )?account|erase|destroy|terminate)\b|削除|退会|解約|删除|刪除|注销|註銷|销户|銷戶/i],
  ['send', /보내|전송|게시|답글|답장|발송|댓글 ?(?:등록|작성)|\b(?:send|post|publish|reply|tweet|broadcast)\b|送信|投稿|返信|発信|发送|發送|发布|發佈|发表|發表|回复|回覆/i],
  ['account', /로그아웃|비밀번호|암호|이메일|메일 주소|권한|소유권|계정 ?(?:연결|연동|전환)|\b(?:log ?out|sign ?out|password|e-?mail|permissions?|ownership|transfer ownership|two-factor|2fa)\b|ログアウト|サインアウト|パスワード|メールアドレス|権限|所有権|登出|退出登录|退出登錄|密码|密碼|邮箱|郵箱|電子郵件|电子邮件|权限|權限|所有权|所有權/i],
];

/** Return matching risk categories in table order or an empty array. */
export function classifyWords(text: string): BrowserActionRisk[] {
  if (!text) return [];
  const found: BrowserActionRisk[] = [];
  for (const [kind, pattern] of WORDS) if (pattern.test(text)) found.push(kind);
  return found;
}

const ordered = (found: ReadonlySet<BrowserActionRisk>): BrowserActionRisk[] => SAFE_ORDER.filter(kind => found.has(kind));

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

const str = (value: unknown, max: number): string => typeof value === 'string' ? value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : '';
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Validate untrusted page data before converting to facts. */
export function readFacts(raw: unknown): FactsRead {
  if (!raw || typeof raw !== 'object') return { state: 'fail' };
  const item = raw as Record<string, unknown>;
  if (item.ok !== true) return item.why === 'none' ? { state: 'none' } : { state: 'fail' };
  const rect = item.rect as Record<string, unknown> | undefined;
  const view = item.view as Record<string, unknown> | undefined;
  const facts: RiskFacts = {
    empty: item.empty === true,
    tag: str(item.tag, 40), role: str(item.role, 40), name: str(item.name, 120), type: str(item.type, 40), secret: item.secret === true,
    inForm: item.inForm === true, isSubmit: item.isSubmit === true, isButton: item.isButton === true, textual: item.textual === true,
    method: str(item.method, 10).toLowerCase(), formOrigin: str(item.formOrigin, 300), dest: str(item.dest, 300), destKey: str(item.destKey, 300),
    inDialog: item.inDialog === true, context: str(item.context, 200), isSearch: item.isSearch === true,
    frameUrl: str(item.frameUrl, 2048), frameOrigin: str(item.frameOrigin, 300),
  };
  if (rect && finite(rect.x) && finite(rect.y) && finite(rect.w) && finite(rect.h)) facts.rect = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  if (view && finite(view.w) && finite(view.h)) facts.view = { w: view.w, h: view.h };
  return { state: 'ok', facts };
}

/**
 * Map facts to risk categories. Unreadable null facts yield unknown.
 * Always match name keywords. Match context only for submit controls or inside forms or dialogs. Matches override safe signals including GET and search.
 * Otherwise classify POST or cross-origin submission as submit except GET searches. Unnamed submit controls or form or dialog buttons yield unknown. Remaining actions are safe.
 * implicit covers Enter submission via type with submit or Enter in a form input.
 */
export function judgeFacts(facts: RiskFacts | null, how: { implicit?: boolean } = {}): BrowserActionRisk[] {
  if (!facts) return ['unknown'];
  if (facts.empty) return [];
  const submits = facts.isSubmit || (how.implicit === true && facts.inForm);
  const found = new Set<BrowserActionRisk>(classifyWords(facts.name));
  if (submits || facts.inForm || facts.inDialog) for (const kind of classifyWords(facts.context)) found.add(kind);
  if (found.size) return ordered(found);
  if (submits) {
    if (facts.method === 'post') return ['submit'];
    if (facts.formOrigin !== '' && facts.formOrigin !== facts.frameOrigin && !facts.isSearch) return ['submit'];
  }
  if (facts.name === '' && (submits || (facts.isButton && (facts.inForm || facts.inDialog)))) return ['unknown'];
  return [];
}

/** Combine upload with unknown on read failure or button click risks on the button path, in table order. */
export function judgeUpload(facts: RiskFacts | null, button: boolean): BrowserActionRisk[] {
  const found = new Set<BrowserActionRisk>(['upload']);
  if (!facts) found.add('unknown');
  else if (button) for (const kind of judgeFacts(facts)) found.add(kind);
  return ordered(found);
}

/** Check Enter, NumpadEnter and Space by base key even with modifiers (Control+Enter counts as enter). Otherwise return null. */
export function pressKind(key: string): 'enter' | 'space' | null {
  const base = parseKey(key, false)?.base ?? key.toLowerCase();
  if (base === 'enter' || base === 'numpadenter') return 'enter';
  if (base === 'space') return 'space';
  return null;
}

/** Check Enter on focused buttons or form inputs and Space only on buttons. */
export function judgePress(facts: RiskFacts | null, kind: 'enter' | 'space'): BrowserActionRisk[] {
  if (!facts) return ['unknown'];
  if (facts.empty) return [];
  if (facts.isButton) return judgeFacts(facts);
  if (kind === 'enter' && facts.inForm && facts.textual) return judgeFacts(facts, { implicit: true });
  // Apply click keyword checks to links opened with Enter too.
  if (kind === 'enter' && (facts.tag === 'a' || facts.role === 'link')) return judgeFacts(facts);
  return [];
}

/** Dialog acceptance is safe for alerts, unknown for empty messages and otherwise classified by keywords. */
export function judgeDialog(type: string, message: string): BrowserActionRisk[] {
  if (type === 'alert') return [];
  const text = message.trim();
  if (!text) return ['unknown'];
  return ordered(new Set(classifyWords(text)));
}

/**
 * Skip prompting only if every matching category passes.
 * Use modes or defaults per category. allow passes, site requires saved origin consent and ask always prompts.
 */
export function grantsCover(origin: string, risks: readonly BrowserActionRisk[], grants: readonly string[] | undefined, modes: BrowserRiskModes | undefined): boolean {
  if (!risks.length) return false;
  return risks.every(kind => {
    const mode = modes?.[kind] ?? BROWSER_RISK_MODE_DEFAULTS[kind];
    if (mode === 'allow') return true;
    return mode === 'site' && grants !== undefined && grants.includes(`${origin}|${kind}`);
  });
}

/** Summarize type text in 120 characters with collapsed whitespace. Omit secret fields. */
export function summarizeText(text: string, secret: boolean): string | undefined {
  if (secret) return undefined;
  const flat = text.replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
  return flat || undefined;
}

const unit = (value: number): number => Math.min(1, Math.max(0, value));
/** Normalize the target rectangle to 0–1 viewport coordinates. Omit for unknown or empty viewports. */
export function rectRatio(facts: RiskFacts): { x: number; y: number; width: number; height: number } | undefined {
  const { rect, view } = facts;
  if (!rect || !view || view.w <= 0 || view.h <= 0 || rect.w <= 0 || rect.h <= 0) return undefined;
  const left = unit(rect.x / view.w);
  const top = unit(rect.y / view.h);
  const width = unit((rect.x + rect.w) / view.w) - left;
  const height = unit((rect.y + rect.h) / view.h) - top;
  return width > 0 && height > 0 ? { x: left, y: top, width, height } : undefined;
}

/** Build BrowserRisk for the approval card. The caller adds image. */
export function buildRisk(input: { risks: BrowserActionRisk[]; op: BrowserRisk['op']; token: string; origin: string; url: string; facts: RiskFacts | null; text?: string; dialog?: string }, tab?: object): BrowserRisk {
  const risk: BrowserRisk = { risks: input.risks, op: input.op, token: input.token, origin: input.origin, url: input.url };
  const facts = input.facts;
  if (facts && !facts.empty) {
    // File inputs classify as textbox like other inputs. Show button on cards to match browser_read accessibility without changing classification or signature.
    const fileInput = facts.tag === 'input' && facts.type === 'file' && facts.role === 'textbox';
    risk.target = { role: fileInput ? 'button' : facts.role || facts.tag, name: facts.name };
    if (facts.dest) risk.destination = facts.dest;
    const rect = rectRatio(facts);
    if (rect) risk.rect = rect;
  }
  if (input.text) risk.text = input.text;
  if (input.dialog !== undefined) risk.dialog = (tab ? redactSecretText(tab, input.dialog) : input.dialog).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  if (tab) {
    if (risk.target) risk.target.name = redactSecretText(tab, risk.target.name);
    for (const key of ['text', 'destination', 'url', 'origin'] as const) {
      const value = risk[key];
      if (value !== undefined) risk[key] = redactSecretText(tab, value);
    }
  }
  return risk;
}

/** Normalize actions for token comparison by sorting fields and excluding grant. */
export function normalizeAction(action: BrowserAction): string {
  const entries = Object.entries(action as unknown as Record<string, unknown>).filter(([name, value]) => name !== 'grant' && value !== undefined);
  return JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
/** Sign role, name, tag, type, form method and destination, link destination, submission flag and frame origin. Dialogs use type|message. Caller appends node ID. */
export const targetSignature = (facts: RiskFacts): string =>
  JSON.stringify([facts.role, facts.name, facts.tag, facts.type, facts.method, facts.formOrigin, facts.dest, facts.destKey, facts.isSubmit, facts.inForm, facts.frameOrigin]);
export const dialogSignature = (type: string, message: string): string => `dialog|${type}|${message.trim().slice(0, 200)}`;

// Approval token storage (10-minute expiry, maximum 32).

const TOKEN_TTL_MS = 10 * 60 * 1000;
const TOKEN_LIMIT = 32;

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

export function createRiskTokens(deps: { now(): number; newToken(): string }): RiskTokens {
  const entries = new Map<string, { record: RiskTokenRecord; at: number }>();
  const prune = (): void => {
    const now = deps.now();
    for (const [token, entry] of entries) if (now - entry.at >= TOKEN_TTL_MS) entries.delete(token);
  };
  const same = (a: RiskTokenRecord, b: RiskTokenRecord): boolean => a.attempt === b.attempt && a.tabId === b.tabId && a.doc === b.doc && a.frame === b.frame
    && a.shareGen === b.shareGen && a.humanGen === b.humanGen && a.action === b.action && a.target === b.target && a.risks === b.risks;
  return {
    issue(record) {
      prune();
      while (entries.size >= TOKEN_LIMIT) entries.delete(entries.keys().next().value as string);
      const token = deps.newToken();
      entries.set(token, { record: { ...record }, at: deps.now() });
      return token;
    },
    take(token, expected) {
      prune();
      const entry = entries.get(token);
      entries.delete(token);
      return Boolean(entry) && same(entry!.record, expected);
    },
    drop(token) { entries.delete(token); },
    hasTab(tabId) {
      prune();
      for (const entry of entries.values()) if (entry.record.tabId === tabId) return true;
      return false;
    },
    clear(match) {
      for (const [token, entry] of entries) if (match(entry.record)) entries.delete(token);
    },
  };
}
