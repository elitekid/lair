import { createHash, randomUUID } from 'node:crypto';
import type { WebContentsView } from 'electron';
import { BROWSER_FILL_LIMITS, BROWSER_FILL_SECTIONS, BROWSER_PROFILE_KINDS, type BrowserFillSection, type BrowserProfileKind } from '../../shared/browser-origins';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { engineText, instructionLanguageOf } from '../../shared/engine-text';
import { t } from '../../shared/i18n/desktop-browser';
import type { BrowserAction, BrowserCall, BrowserOutcome, BrowserResult, BrowserRisk } from '../../shared/preview-agent';
import type { PreviewFillPreview, PreviewFillResult, PreviewProfileValues } from '../../shared/preview-tab';
import { grantsCover, type RiskTokenRecord, type RiskTokens } from './action-risk';
import { FIELD_FOCUS, frameHolds, ownersFocused, reachesTop, sameOriginChain, type FillFrameGuard, type FillFrameInfo } from './fill-frame';
import { LOGIN_USER_TYPES, PICK_LOGIN_USER } from './login-fields';
import { evaluatedDocument, FILL_AFTER_EVALUATE, recordSecret, RESTORED_SECRET_DOCUMENT, settleSecretWrite, unknownSecretNodes } from './secret-guard';
import { beginAgentInput, endAgentInput } from './tab-view';
import { secondsLeft, totpCode } from './totp';
import { isPlainHttpOrigin, isStorableOrigin, maskUsername, type Vault } from './vault';

/**
 * Login, two-factor code and profile autofill.
 * preview-browser.ts owns tab-wide notifications. Access tabs only via the injected debugger sender.
 * Never include passwords, codes or profile values in logs, exception messages or results.
 */

type Params = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** browser_logins rows include ID, masked username, last use and available contents. Shared with Chrome tabs (chrome/login.ts). */
export function loginLines(matches: ReturnType<Vault['matches']>, language: BrowserCall['language']): string {
  return matches.map(match => engineText(RT.loginsLine, language)(match.id, maskUsername(match.username),
    match.lastUsedAt === null ? engineText(RT.loginsNever, language) : new Date(match.lastUsedAt).toISOString().slice(0, 10),
    [match.password ? engineText(RT.loginsHasPassword, language) : '', match.code ? engineText(RT.loginsHasCode, language) : ''].filter(Boolean).join(engineText(RT.loginsHasJoin, language)))).join('\n');
}

/** Structural subset of preview-browser.ts Tab read and written by autofill. */
export interface FillTab {
  closed: boolean;
  suspended: boolean;
  partition: string;
  doc: number;
  userTurn: boolean;
  human: object | null;
  shareGen: number;
  humanGen: number;
  dispatching: number;
  view: WebContentsView;
  typedDoc: number | null;
  agentInputs: number;
  humanRight: object | null;
  info: { id: string; url: string; takeover?: unknown };
}

/** Agent call context fields used by autofill. */
export interface FillContext {
  language: BrowserCall['language'];
  check(): void;
}

export interface AutofillDeps<T extends FillTab> {
  /** Guest windows do not use the vault. */
  guest: boolean;
  /** Send one debugger command with a timeout. */
  sendOn(tab: T, method: string, params?: Params): Promise<Params>;
  riskTokens: RiskTokens;
  /** URL origin from preview-browser.ts originOf. */
  originOf(url: string): string;
  attemptKeyOf(value: { sessionId: string; turnId: string; attemptId: string }): string;
  result(call: BrowserCall, outcome: BrowserOutcome, body: string, extra?: Partial<BrowserResult>): BrowserResult;
  vault: Pick<Vault, 'status' | 'load' | 'find' | 'reveal' | 'touch' | 'matches' | 'revealCode' | 'profiles' | 'findProfile' | 'revealProfile' | 'touchProfile'>;
  /** Delay in ms before clearing the app input flag. */
  inputGraceMs: number;
  /** Display language code for matching country names. */
  uiLanguage(): string;
}

export type FillCode = 'vault-no-keyring' | 'no-keyring' | 'no-login-field' | 'frame-unsupported' | 'origin-mismatch' | 'not-found' | 'changed' | 'uncertain' | 'unavailable'
  | 'no-password' | 'no-code-field' | 'decrypt-failed' | 'no-field' | 'needs-section' | 'expired' | 'evaluated' | 'restored';
interface FieldRef { objectId: string; backendNodeId: number }
/** Field with its full serialized SIGNATURE. */
interface SignedRef extends FieldRef { sig: string }
interface FillPlan {
  item: { id: string; origin: string; username: string; rev: number };
  /** Login and top frame IDs and document loaderIds. Search top and same-origin, same-process children. Manual fills also support same-session children matching the entry origin across origins. */
  frameId: string; loaderId: string; topFrameId: string; topLoaderId: string;
  /** For manual child fills when top and entry origins differ, retain the top origin to verify immediately before input. */
  crossTopOrigin?: string;
  /** Null denotes a username-only first login step. Manual fills enter the username and AI fills are refused. */
  password: FieldRef | null; username: FieldRef | null;
}
/**
 * Two-factor candidates include an optional single field and groups of 2–8 in document order. Choose at execution once decryption reveals code length.
 * Each candidate carries a signature. Approval tokens and expectations bind all candidate nodes and the signature hash.
 */
interface CodePlan {
  item: { id: string; origin: string; username: string; rev: number };
  frameId: string; loaderId: string; topFrameId: string; topLoaderId: string;
  single: SignedRef | null; groups: SignedRef[][];
}
/** Approval expectations. Stop with 'changed' if any value changes during fill. */
export interface FillExpect {
  attempt: string;
  rev: number; shareGen: number; humanGen: number; doc: number;
  frameId: string; loaderId: string; topFrameId: string; topLoaderId: string; password: number | null; username: number | null;
}
/** Two-factor approval binds single and groups backendNodeIds in document order and sigs as SHA-256 of all candidate signatures. */
export interface CodeExpect {
  attempt: string;
  rev: number; shareGen: number; humanGen: number; doc: number;
  frameId: string; loaderId: string; topFrameId: string; topLoaderId: string; single: number | null; groups: number[][]; sigs: string;
}
/** Frame and frame set rechecked immediately before input (fill-frame.ts). */
type FrameInfo = FillFrameInfo;
type FrameGuard = FillFrameGuard;
type Located = { kind: 'none' | 'many' | 'frames' } | { kind: 'found'; password: FieldRef | null; username: FieldRef | null };
type CodeLocated = { kind: 'none' | 'many' | 'frames' } | { kind: 'found'; single: SignedRef | null; groups: SignedRef[][] };
type FillPrep = { ok: true; plan: FillPlan } | { ok: false; code: FillCode };
type CodePrep = { ok: true; plan: CodePlan } | { ok: false; code: FillCode };
export type FillDone = { ok: true; username: string } | { ok: false; code: FillCode };

/** plain preserves stored values, street-* joins address lines with newline for textarea or ', ' for input, country-name uses localized text and select chooses an option. */
type ProfileConv = 'plain' | 'street-lines' | 'street-join' | 'country-name' | 'select';
const PROFILE_CONVS: readonly string[] = ['plain', 'street-lines', 'street-join', 'country-name', 'select'];
/** Tier 1 uses autocomplete, 2 uses email or tel type and 3 guesses from name, id and label keywords. */
interface ProfileField { nodeId: number; objectId: string; kind: BrowserProfileKind; conv: ProfileConv; tier: 1 | 2 | 3; name: string; sig: string }
interface ProfileSection { kind: BrowserFillSection; fields: ProfileField[] }
/** Field objectIds are valid only when creating the plan. Clear cached copies and resolve fresh IDs on use. */
interface ProfilePlan {
  partition: string;
  profile: { id: string; rev: number; kinds: BrowserProfileKind[] };
  origin: string; topFrameId: string; topLoaderId: string; frameId: string; loaderId: string;
  lang: string; focus: number; sections: ProfileSection[];
}
type ProfileBuilt = { ok: true; plan: ProfilePlan } | { ok: false; code: FillCode };
type ProfileDone = { ok: true; count: number } | { ok: false; code: FillCode };
interface ProfileExpect { shareGen: number; humanGen: number; doc: number }
interface StoredPlan { tabId: string; at: number; plan: ProfilePlan }

const FILL_GROUP = 'lair-fill';
/** Manual preview retention and capacity. Prune on insertion and retrieval without timers. */
const PLAN_TTL_MS = 120_000;
const PLAN_LIMIT = 16;
/** Wait for the next step if fewer than this many seconds remain before code rotation. */
const CODE_MIN_SECONDS = 3;
/** User-facing fill failure messages. */
const FILL_FAILED: Record<FillCode, (language: string) => string> = {
  restored: language => engineText(RESTORED_SECRET_DOCUMENT, instructionLanguageOf(language)),
  evaluated: language => engineText(FILL_AFTER_EVALUATE, instructionLanguageOf(language)),
  'vault-no-keyring': () => t('desktopBrowser.vault.fillFailed.vault-no-keyring'),
  'no-keyring': () => t('desktopBrowser.vault.fillFailed.no-keyring'),
  'no-login-field': () => t('desktopBrowser.vault.fillFailed.no-login-field'),
  'frame-unsupported': () => t('desktopBrowser.vault.fillFailed.frame-unsupported'),
  'origin-mismatch': () => t('desktopBrowser.vault.fillFailed.origin-mismatch'),
  'not-found': () => t('desktopBrowser.vault.fillFailed.not-found'),
  changed: () => t('desktopBrowser.vault.fillFailed.changed'),
  uncertain: () => t('desktopBrowser.vault.fillFailed.uncertain'),
  unavailable: () => t('desktopBrowser.vault.fillFailed.unavailable'),
  'no-password': () => t('desktopBrowser.vault.fillFailed.no-password'),
  'no-code-field': () => t('desktopBrowser.vault.fillFailed.no-code-field'),
  'decrypt-failed': () => t('desktopBrowser.vault.fillFailed.decrypt-failed'),
  'no-field': () => t('desktopBrowser.vault.fillFailed.no-field'),
  'needs-section': () => t('desktopBrowser.vault.fillFailed.needs-section'),
  expired: () => t('desktopBrowser.vault.fillFailed.expired'),
};
/** Model-facing login and code fill errors. */
const FILL_TEXT: Record<FillCode, { readonly ko: string; readonly en: string }> = {
  restored: RESTORED_SECRET_DOCUMENT,
  evaluated: FILL_AFTER_EVALUATE,
  'vault-no-keyring': RT.fillLoginNoKeyring, 'no-keyring': RT.fillLoginNoKeyring, 'no-login-field': RT.fillLoginNoField, 'frame-unsupported': RT.fillLoginFrame,
  'origin-mismatch': RT.fillLoginOrigin, 'not-found': RT.fillLoginNotFound, changed: RT.fillLoginChanged, uncertain: RT.fillLoginUncertain, unavailable: RT.fillLoginUnavailable,
  'no-password': RT.fillLoginNoPassword, 'no-code-field': RT.fillCodeNoField, 'decrypt-failed': RT.fillDecryptFailed, 'no-field': RT.fillLoginNoField,
  'needs-section': RT.fillLoginChanged, expired: RT.fillLoginChanged,
};
/** Model-facing profile fill errors. */
const PROFILE_TEXT: Record<FillCode, { readonly ko: string; readonly en: string }> = {
  restored: RESTORED_SECRET_DOCUMENT,
  evaluated: FILL_AFTER_EVALUATE,
  'vault-no-keyring': RT.fillProfileNoKeyring, 'no-keyring': RT.fillProfileNoKeyring, 'no-login-field': RT.fillProfileNoField, 'frame-unsupported': RT.fillProfileFrame,
  'origin-mismatch': RT.fillProfileOrigin, 'not-found': RT.fillProfileNotFound, changed: RT.fillProfileChanged, uncertain: RT.fillLoginUncertain, unavailable: RT.fillProfileUnavailable,
  'no-password': RT.fillProfileChanged, 'no-code-field': RT.fillProfileNoField, 'decrypt-failed': RT.fillDecryptFailed, 'no-field': RT.fillProfileNoField,
  'needs-section': RT.fillProfileChanged, expired: RT.fillProfileChanged,
};

/** Shared visibility and writability check for all field locators. */
const USABLE = String.raw`const usable = (el) => {
      if (!el || !el.isConnected || el.disabled || el.readOnly) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    };`;

/**
 * Locate login fields in the isolated world without reading values. For exactly one visible writable password field return [password, same-form username from login-fields.ts or null].
 * Without passwords or iframes return [null, field] for exactly one visible text or email input or username or email autocomplete field, even if populated.
 * Accept username-only results at top level only. Return 'frames' to search iframes, 'many' for ambiguity or null for none. Avoid Korean literals for build checks.
 */
const LOGIN_LOCATE = String.raw`(() => {
    ${USABLE}
    const passwords = Array.from(document.querySelectorAll('input[type=password]')).filter(usable);
    if (passwords.length === 0) {
      const users = Array.from(document.querySelectorAll('input')).filter((el) => {
        if (!usable(el)) return false;
        const words = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
        const kind = (el.type || 'text').toLowerCase();
        return kind === 'text' || kind === 'email' || words.includes('username') || words.includes('email');
      });
      if (users.length === 1 && !document.querySelector('iframe, frame')) return [null, users[0]];
      return document.querySelector('iframe, frame') ? 'frames' : null;
    }
    if (passwords.length !== 1) return 'many';
    const pw = passwords[0];
    const pool = pw.form ? Array.from(pw.form.elements) : Array.from(document.querySelectorAll('input'));
    return [pw, ${PICK_LOGIN_USER}(pool, pw, usable)];
  })()`;

/**
 * Serialize [tag, type, autocomplete, name, id, maxLength, all select [value, text] options or null] as JSON to avoid ambiguity from truncation or delimiters.
 * Use the same expression for location, final verification and option selection.
 */
const SIGNATURE = String.raw`JSON.stringify([el.tagName.toLowerCase(), el.type || '', el.getAttribute('autocomplete') || '', el.getAttribute('name') || '', el.id || '', el.maxLength === undefined ? null : el.maxLength, el.tagName === 'SELECT' ? Array.from(el.options).map((option) => [option.value, option.text]) : null])`;
/** Discard results exceeding the per-signature character limit. Truncation would invalidate comparisons. */
const SIGNATURE_LIMIT = 100_000;

/**
 * Locate two-factor candidates without reading values in the isolated world. Include only visible writable text, tel, number and search inputs.
 * Prefer a unique one-time-code autocomplete token unless maxlength is 1, which suggests a split code and requires group detection.
 * Only without groups, accept a unique otp, totp, 2fa, mfa or one-time match in name, id or autocomplete. Return 'many' for multiple matches.
 * Collect consecutive groups of 2–8 maxlength=1 fields sharing a form or parent. Split at changes in the nearest ancestor containing multiple inputs,
 * skipping single-input wrappers so separate six- and four-field sets stay distinct. Choose at execution when code length is known.
 * Without candidates return 'frames' if iframes exist or null otherwise. Return 'many' above the total candidate limit.
 * Return meta as JSON with single and group indices and signatures, plus elements as a field array. Avoid Korean literals for build checks.
 */
const CODE_LOCATE = String.raw`(() => {
    ${USABLE}
    const allowed = new Set(['text', 'tel', 'number', 'search']);
    const inputs = Array.from(document.querySelectorAll('input')).slice(0, 600).filter((el) => allowed.has(el.type) && usable(el));
    const tokens = (el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    const sigOf = (el) => ${SIGNATURE};
    const coded = inputs.filter((el) => tokens(el).includes('one-time-code'));
    let single = coded.length === 1 && coded[0].maxLength !== 1 ? coded[0] : null;
    const scopes = new Map();
    for (const el of inputs) {
      const scope = el.form || el.parentElement;
      if (!scopes.has(scope)) scopes.set(scope, []);
      scopes.get(scope).push(el);
    }
    const holders = new Map();
    const holderOf = (el) => {
      if (holders.has(el)) return holders.get(el);
      let node = el.parentElement;
      while (node && node.querySelectorAll('input').length < 2) node = node.parentElement;
      holders.set(el, node);
      return node;
    };
    const runs = [];
    for (const list of scopes.values()) {
      let run = [];
      const flush = () => { if (run.length >= 2 && run.length <= 8) runs.push(run); run = []; };
      for (const el of list) {
        if (el.maxLength !== 1) { flush(); continue; }
        if (run.length && holderOf(el) !== holderOf(run[0])) flush();
        run.push(el);
      }
      flush();
    }
    if (!single && runs.length === 0) {
      const hint = /otp|totp|2fa|mfa|one-time/i;
      const named = inputs.filter((el) => hint.test(el.getAttribute('name') || '') || hint.test(el.id || '') || hint.test(el.getAttribute('autocomplete') || ''));
      if (named.length > 1) return 'many';
      if (named.length === 1) single = named[0];
    }
    if (!single && runs.length === 0) return document.querySelector('iframe, frame') ? 'frames' : null;
    const elements = [];
    const take = (el) => { elements.push(el); return { e: elements.length - 1, sig: sigOf(el) }; };
    const meta = { single: single ? take(single) : null, groups: runs.map((run) => run.map(take)) };
    if (elements.length > ${BROWSER_FILL_LIMITS.fields}) return 'many';
    return { meta: JSON.stringify(meta), elements };
  })()`;

/**
 * Locate profile fields without reading values in the isolated world. Return { holder } for a focused iframe so the caller can descend.
 * Collect up to BROWSER_FILL_LIMITS.fields visible writable text, email, tel, search, textarea or select fields in the focused form, best matching form or document if no forms.
 * For tier 1 strip HTML autocomplete prefixes section-*, shipping, billing, home, work, mobile, fax and pager and map known field names. Skip unknown names.
 * For missing, on or off use email or tel type (tier 2), then name, id or label guesses (tier 3). Escape Korean keywords as Unicode for build checks.
 * Return meta as JSON with lang, focused section index and sections, plus elements as a field array.
 */
const PROFILE_LOCATE = String.raw/* i18n-keep: Page keywords for inferring name and address fields on Korean forms. */`(() => {
    ${USABLE}
    const active = document.activeElement;
    if (active && (active.tagName === 'IFRAME' || active.tagName === 'FRAME')) return { meta: JSON.stringify({ holder: true }), elements: [active] };
    const clip = (text, size) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, size).replace(/[\uD800-\uDBFF]$/, '');
    const typeOk = new Set(['text', 'email', 'tel', 'search']);
    const MAP = { 'name': 'name', 'given-name': 'given-name', 'family-name': 'family-name', 'organization': 'organization', 'email': 'email', 'tel': 'tel',
      'country': 'country', 'country-name': 'country', 'postal-code': 'postal-code', 'address-level1': 'address-level1', 'address-level2': 'address-level2',
      'street-address': 'address-line1', 'address-line1': 'address-line1', 'address-line2': 'address-line2' };
    const RULES = [
      ['address-line2', /(address|addr)[-_ ]?(2|line2|two)|(^|[^a-z])(apt|suite|unit|detail)|상세/],
      ['postal-code', /zip|postal|post[-_ ]?code|우편/],
      ['email', /e[-_ ]?mail|메일/],
      ['tel', /(^|[^a-z])(tel|phone|mobile|cell)|휴대폰|전화/],
      ['address-level2', /(^|[^a-z])city|시군구/],
      ['address-level1', /(^|[^a-z])(state|province|region)|시도/],
      ['organization', /company|organi[sz]ation|회사/],
      ['address-line1', /address|addr|street|주소/],
      ['given-name', /(first|given)[-_ ]?name/],
      ['family-name', /(last|family|sur)[-_ ]?name/],
      ['name', /(^|[^a-z])name|이름/],
    ];
    // Skip login IDs (userid, login), coupons and cards. Allow user alone since Korean signup forms use userName and userEmail for name and email.
    const SKIP = /user[-_ ]?id|login|nick|account|captcha|coupon|promo|card|passw|otp|search|query/;
    // Exclude nested inputs and options from label text so wrapped selects do not skew field names or guesses.
    const labelText = (label) => {
      const copy = label.cloneNode(true);
      copy.querySelectorAll('input, select, option, textarea, button').forEach((child) => child.remove());
      return copy.textContent || '';
    };
    const guess = (el) => {
      const hay = [el.getAttribute('name') || '', el.id || '', Array.from(el.labels || []).map(labelText).join(' ')].join(' ').toLowerCase();
      if (SKIP.test(hay)) return null;
      for (const [kind, pattern] of RULES) if (pattern.test(hay)) return kind;
      return null;
    };
    const classify = (el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === 'input' && !typeOk.has(el.type)) return null;
      if (!usable(el)) return null;
      const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
      let at = 0;
      let section = '';
      let scope = '';
      if (tokens[at] && tokens[at].startsWith('section-')) { section = tokens[at]; at++; }
      if (tokens[at] === 'shipping' || tokens[at] === 'billing') { scope = tokens[at]; at++; }
      if (['home', 'work', 'mobile', 'fax', 'pager'].includes(tokens[at])) at++;
      const word = tokens[at];
      let kind = null;
      let tier = 3;
      let conv = 'plain';
      if (word && word !== 'on' && word !== 'off' && word !== 'webauthn') {
        if (!Object.prototype.hasOwnProperty.call(MAP, word)) return null;
        kind = MAP[word];
        tier = 1;
        if (word === 'street-address') conv = tag === 'textarea' ? 'street-lines' : 'street-join';
        if (word === 'country-name' && tag !== 'select') conv = 'country-name';
      } else if (el.type === 'email') { kind = 'email'; tier = 2; }
      else if (el.type === 'tel') { kind = 'tel'; tier = 2; }
      else { kind = guess(el); tier = 3; }
      if (!kind) return null;
      if (tag === 'select') {
        if (conv.startsWith('street')) return null;
        conv = 'select';
      }
      return { kind, conv, tier, section, scope };
    };
    const nameOf = (el) => {
      const first = [el.labels && el.labels[0] ? labelText(el.labels[0]) : '', el.getAttribute('aria-label'), el.getAttribute('placeholder')].map((text) => clip(text, 40)).find((text) => text);
      return first || '';
    };
    const sigOf = (el) => ${SIGNATURE};
    const all = Array.from(document.querySelectorAll('input, textarea, select')).slice(0, 600);
    const found = [];
    for (const el of all) { const info = classify(el); if (info) found.push({ el, info }); }
    const focusEl = active && active !== document.body && all.includes(active) ? active : null;
    let form = null;
    if (focusEl) form = focusEl.form || null;
    else {
      const counts = new Map();
      for (const item of found) { const key = item.el.form || null; counts.set(key, (counts.get(key) || 0) + 1); }
      let best = -1;
      for (const [key, count] of counts) { if (count > best) { best = count; form = key; } }
    }
    const chosen = found.filter((item) => (item.el.form || null) === form).slice(0, ${BROWSER_FILL_LIMITS.fields});
    const sections = [];
    const index = new Map();
    const elements = [];
    for (const item of chosen) {
      const info = item.info;
      const key = info.section + '|' + info.scope;
      let at = index.get(key);
      if (at === undefined) { at = sections.length; index.set(key, at); sections.push({ kind: info.scope || (info.section ? 'named' : 'none'), fields: [] }); }
      sections[at].fields.push({ e: elements.length, kind: info.kind, conv: info.conv, tier: info.tier, name: nameOf(item.el), sig: sigOf(item.el) });
      elements.push(item.el);
    }
    const focus = focusEl ? chosen.findIndex((item) => item.el === focusEl) : -1;
    const focusSection = focus >= 0 ? sections.findIndex((section) => section.fields.some((field) => field.e === focus)) : -1;
    return { meta: JSON.stringify({ lang: clip(document.documentElement.lang, 20), focus: focusSection, sections }), elements };
  })()`;

const CLEAR_FIELD = `function () { this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return true; }`;
// Verify the owning frame is active in every ancestor document. A child activeElement alone can still match after focus moves to another parent field.
// Avoid document.hasFocus() because hidden agent tabs may always return false. Same-origin chains through the top allow frameElement access here.
// Cross-origin manual login blocks frameElement. Use fill-frame.ts FIELD_FOCUS inside the frame and ownersFocused via CDP for owning iframes.
const FOCUS_CHECK = `function () {
    if (this !== document.activeElement || !this.isConnected) return false;
    try {
      for (let w = window; w !== w.top; w = w.parent) {
        const holder = w.frameElement;
        if (!holder || holder.ownerDocument.activeElement !== holder) return false;
      }
    } catch (e) { return false; }
    return true;
  }`;
const VALUE_LENGTH = `function () { return this.value.length; }`;
const SIGNATURE_OF = `function () { const el = this; return ${SIGNATURE}; }`;
/** Login input type or empty string for non-inputs. Verify unsigned username and password fields before writing. */
const INPUT_TYPE_OF = `function () { return this instanceof HTMLInputElement ? (this.type || 'text').toLowerCase() : ''; }`;
const PASSWORD_TYPES: readonly string[] = ['password'];
// Pass values and expected signatures only as arguments outside function source. On mismatch return { state: 'changed' } without modifying anything.
// Return { state: 'none' } without a matching option or { state: 'ok', index: selected option index } on selection.
const SELECT_PICK = `function (codes, names, expected) {
    const el = this;
    if (${SIGNATURE} !== expected) return { state: 'changed', index: -1 };
    const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
    const list = Array.from(el.options);
    let found = list.findIndex((option) => !option.disabled && codes.some((code) => same(option.value, code)));
    if (found < 0) found = list.findIndex((option) => !option.disabled && names.some((name) => same(option.text, name)));
    if (found < 0) return { state: 'none', index: -1 };
    el.selectedIndex = found;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.selectedIndex === found ? { state: 'ok', index: found } : { state: 'bad', index: -1 };
  }`;

export interface Autofill<T extends FillTab, C extends FillContext> {
  /** Vault login fill. Only agents pass approval-bound expect and ctx. */
  fillLogin(tab: T, itemId: string, actor: 'human' | 'agent', expect?: FillExpect, ctx?: C): Promise<FillDone>;
  /** Two-factor code fill. Only agents pass approval-bound expect and ctx. */
  fillCode(tab: T, itemId: string, actor: 'human' | 'agent', expect?: CodeExpect, ctx?: C): Promise<FillDone>;
  /** browser_logins */
  loginsForAgent(call: BrowserCall, tab: T, ctx: C): Promise<BrowserResult>;
  /** browser_fill_login fills a two-factor code when part is code. */
  fillLoginForAgent(call: BrowserCall, tab: T, ctx: C, action: Extract<BrowserAction, { op: 'fill-login' }>): Promise<BrowserResult>;
  /** browser_profiles */
  profilesForAgent(call: BrowserCall, tab: T, ctx: C): Promise<BrowserResult>;
  /** browser_fill_profile */
  fillProfileForAgent(call: BrowserCall, tab: T, ctx: C, action: Extract<BrowserAction, { op: 'fill-profile' }>): Promise<BrowserResult>;
  /** Manual preview caches all section plans for 2 minutes and returns fields or { error: failure code } for UI translation. */
  profileFillPreview(tab: T, profileId: string): Promise<PreviewFillPreview | { error: string }>;
  /** Consume a manual preview once. Fill selected indices (on) in section only if rediscovered fields match. */
  profileFill(tab: T, planId: string, section: number, on: number[]): Promise<PreviewFillResult>;
  /** On tab close clear preview plans, expiry waits and input grace timers. Resolve pending waits immediately. */
  dropPlans(tabId: string): void;
  /** Release all tab timers and plans on browser cleanup. */
  dispose(): void;
  /** Actual top frame securityOrigin or '' if unavailable. */
  topOrigin(tab: T): Promise<string>;
  /** User-facing fill failure messages. */
  failedText(code: FillCode): string;
}

/** Validate code locator meta with contiguous zero-based indices. Return null for malformed data or oversized signatures. */
function readCodeMeta(text: string): { count: number; single: { e: number; sig: string } | null; groups: { e: number; sig: string }[][] } | null {
  try {
    const raw = JSON.parse(text) as Params | null;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.groups) || raw.groups.length > BROWSER_FILL_LIMITS.fields) return null;
    let count = 0;
    const read = (value: unknown): { e: number; sig: string } | null => {
      const field = value as Params | null;
      if (!field || field.e !== count || typeof field.sig !== 'string' || field.sig.length > SIGNATURE_LIMIT) return null;
      count++;
      return { e: field.e, sig: field.sig };
    };
    let single: { e: number; sig: string } | null = null;
    if (raw.single !== null) {
      single = read(raw.single);
      if (!single) return null;
    }
    const groups: { e: number; sig: string }[][] = [];
    for (const group of raw.groups as unknown[]) {
      if (!Array.isArray(group) || group.length < 2 || group.length > 8) return null;
      const fields: { e: number; sig: string }[] = [];
      for (const each of group) {
        const field = read(each);
        if (!field) return null;
        fields.push(field);
      }
      groups.push(fields);
    }
    if (count > BROWSER_FILL_LIMITS.fields || (!single && !groups.length)) return null;
    return { count, single, groups };
  } catch { return null; }
}

/** Read maxLength from a field signature. Default to -1 if absent or null if malformed. */
function maxLengthOfSig(sig: string): number | null {
  try {
    const parsed = JSON.parse(sig) as unknown;
    const max = Array.isArray(parsed) ? parsed[5] : undefined;
    return typeof max === 'number' && Number.isInteger(max) ? max : null;
  } catch { return null; }
}

/** Number of select options in a signature or zero for other fields or malformed signatures. */
function selectOptionCount(sig: string): number {
  try {
    const parsed = JSON.parse(sig) as unknown;
    const options = Array.isArray(parsed) ? parsed[6] : undefined;
    return Array.isArray(options) ? options.length : 0;
  } catch { return 0; }
}

/** Approval-bound hash of all code candidate signatures. */
const codeSigHash = (single: SignedRef | null, groups: SignedRef[][]): string =>
  createHash('sha256').update(JSON.stringify([single?.sig ?? null, groups.map(group => group.map(field => field.sig))])).digest('hex');

/** Check rediscovered single and grouped nodes and all signatures against approval expectations exactly. */
const codeCandidatesMatch = (expect: CodeExpect, plan: CodePlan): boolean =>
  expect.single === (plan.single?.backendNodeId ?? null) && expect.groups.length === plan.groups.length
  && expect.groups.every((group, at) => group.length === plan.groups[at]!.length && group.every((node, index) => node === plan.groups[at]![index]!.backendNodeId))
  && expect.sigs === codeSigHash(plan.single, plan.groups);

/**
 * Once code length is known prefer a single candidate with absent maxlength (-1) or enough capacity.
 * Otherwise require exactly one group matching the digit count. Return null on ambiguity or absence. Use only planned candidates.
 */
function pickCodeFields(plan: CodePlan, digits: number): SignedRef[] | null {
  if (plan.single) {
    const max = maxLengthOfSig(plan.single.sig);
    if (max !== null && (max < 0 || max >= digits)) return [plan.single];
  }
  const fits = plan.groups.filter(group => group.length === digits);
  return fits.length === 1 ? fits[0]! : null;
}

/** Compare country names across languages to allow spelling variations. Skip unknown languages and codes. */
function regionNames(code: string, languages: string[]): string[] {
  const names = new Set<string>();
  for (const language of languages) {
    try {
      const name = new Intl.DisplayNames([language], { type: 'region' }).of(code);
      if (name && name !== code) names.add(name);
    } catch { /* Unknown language or code. */ }
  }
  return [...names];
}

/** Profile kinds needed for this field. Either street line suffices for a combined address. */
const needKinds = (field: { kind: BrowserProfileKind; conv: ProfileConv }): BrowserProfileKind[] =>
  field.conv === 'street-lines' || field.conv === 'street-join' ? ['address-line1', 'address-line2'] : [field.kind];

export function createAutofill<T extends FillTab, C extends FillContext = FillContext>(deps: AutofillDeps<T>): Autofill<T, C> {
  const { guest, sendOn, riskTokens, originOf, attemptKeyOf, result, vault, inputGraceMs: INPUT_GRACE_MS, uiLanguage } = deps;
  const filling = new Set<string>();
  /** In-memory manual preview plans expire after 2 minutes, with 16 entries maximum and removal on retrieval. */
  const plans = new Map<string, StoredPlan>();

  /**
   * Flatten Page.getFrameTree into the top frame and all frames (up to 64). Use only CDP securityOrigin. Map missing, empty or 'null' to '' without URL fallback.
   * Return null on failure.
   */
  async function frameTreeOf(tab: T): Promise<{ top: FrameInfo; all: FrameInfo[] } | null> {
    try {
      const all: FrameInfo[] = [];
      const walk = (node: Params, parentId: string | null): void => {
        const frame = (node.frame ?? {}) as Params;
        if (typeof frame.id !== 'string' || typeof frame.loaderId !== 'string' || all.length >= 64) return;
        const origin = typeof frame.securityOrigin === 'string' && frame.securityOrigin !== 'null' ? frame.securityOrigin : '';
        all.push({ id: frame.id, loaderId: frame.loaderId, origin, parentId });
        for (const child of Array.isArray(node.childFrames) ? node.childFrames as Params[] : []) walk(child, frame.id);
      };
      walk(((await sendOn(tab, 'Page.getFrameTree')).frameTree ?? {}) as Params, null);
      const top = all[0];
      return top ? { top, all } : null;
    } catch { return null; }
  }
  /** Top frame ID, document loaderId and actual origin or null on failure. */
  const topFrameOf = async (tab: T): Promise<FrameInfo | null> => (await frameTreeOf(tab))?.top ?? null;
  const releaseFill = (tab: T): void => { if (!tab.closed && !tab.suspended) sendOn(tab, 'Runtime.releaseObjectGroup', { objectGroup: FILL_GROUP }).catch(() => undefined); };

  /** Track code expiry and input grace timers per tab. On closure or disposal clear timers and invoke run immediately to end waits or clear flags. */
  interface HeldTimer { timer: NodeJS.Timeout; run(): void }
  const held = new Map<string, Set<HeldTimer>>();
  function holdTimer(tab: T, ms: number, run: () => void): void {
    if (tab.closed) { run(); return; }
    const tabId = tab.info.id;
    const entry: HeldTimer = { run, timer: setTimeout(() => { forget(); run(); }, ms) };
    function forget(): void {
      const set = held.get(tabId);
      set?.delete(entry);
      if (set && !set.size) held.delete(tabId);
    }
    const set = held.get(tabId) ?? new Set<HeldTimer>();
    set.add(entry);
    held.set(tabId, set);
  }
  function releaseTimers(tabId: string): void {
    const set = held.get(tabId);
    held.delete(tabId);
    for (const entry of set ?? []) { clearTimeout(entry.timer); entry.run(); }
  }
  /** Wait ms or finish early on tab closure or disposal so the caller's recheck reports 'changed'. */
  const wait = (tab: T, ms: number): Promise<void> => new Promise(resolve => holdTimer(tab, ms, resolve));
  /** Delay clearing the app input flag (dispatching). */
  const graceDispatch = (tab: T): void => holdTimer(tab, INPUT_GRACE_MS, () => { endAgentInput(tab); });

  /** Convert up to limit array elements to FieldRef with element object ID and backendNodeId. */
  async function refsOf(tab: T, arrayId: string, limit: number): Promise<FieldRef[]> {
    const props = await sendOn(tab, 'Runtime.getProperties', { objectId: arrayId, ownProperties: true });
    const entries = ((props.result ?? []) as Params[]).filter(entry => /^\d+$/.test(String(entry.name))).sort((a, b) => Number(a.name) - Number(b.name)).slice(0, limit);
    const refs: FieldRef[] = [];
    for (const entry of entries) {
      const objectId = entry.value?.objectId;
      if (typeof objectId !== 'string') continue;
      const node = await sendOn(tab, 'DOM.describeNode', { objectId });
      if (typeof node.node?.backendNodeId === 'number') refs.push({ objectId, backendNodeId: node.node.backendNodeId });
    }
    return refs;
  }

  /**
   * Check vault status, entry, exact origin and login field location without accessing secrets. Reuse for approval cards and immediately before filling.
   * When top and entry origins match search top and same-origin frames. Otherwise exclude top for both manual and AI fills.
   * Require one unambiguous same-session child matching the entry origin with exactly one login field.
   */
  async function prepareFill(tab: T, itemId: string): Promise<FillPrep> {
    if (guest || tab.closed || tab.suspended) return { ok: false, code: 'unavailable' };
    const partition = tab.partition;
    const docAtStart = tab.doc;
    const [status] = await Promise.all([vault.status(), vault.load(partition)]);
    if (status.state === 'no-keyring') return { ok: false, code: 'vault-no-keyring' };
    if (status.state !== 'ready') return { ok: false, code: 'unavailable' };
    const item = vault.find(partition, itemId);
    if (!item) return { ok: false, code: 'not-found' };
    // Code-only entries require part 'code' and cannot fill passwords.
    if (!item.password) return { ok: false, code: 'no-password' };
    const tree = await frameTreeOf(tab);
    const top = tree?.top;
    // Manual and AI fills share cross-origin child handling when the known top origin differs from the storable entry origin.
    const cross = !!top && top.origin !== '' && top.origin !== item.origin && isStorableOrigin(item.origin);
    if (!tree || !top || !(cross || (isStorableOrigin(top.origin) && top.origin === item.origin))) return { ok: false, code: 'origin-mismatch' };
    /** Apply the same locator per frame requiring exactly one visible password field across its document. */
    const locate = async (frame: FrameInfo): Promise<Located> => {
      const world = await sendOn(tab, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'lair-fill' });
      const found = await sendOn(tab, 'Runtime.evaluate', { expression: LOGIN_LOCATE, contextId: world.executionContextId, objectGroup: FILL_GROUP, returnByValue: false });
      const value = (found.result ?? {}) as Params;
      if (found.exceptionDetails) return { kind: 'none' };
      if (value.type === 'string') return { kind: value.value === 'frames' ? 'frames' : value.value === 'many' ? 'many' : 'none' };
      if (value.subtype !== 'array' || typeof value.objectId !== 'string') return { kind: 'none' };
      const props = await sendOn(tab, 'Runtime.getProperties', { objectId: value.objectId, ownProperties: true });
      const fieldAt = async (name: '0' | '1'): Promise<FieldRef | null> => {
        const objectId = ((props.result ?? []) as Params[]).find(entry => entry.name === name)?.value?.objectId;
        if (typeof objectId !== 'string') return null;
        const node = await sendOn(tab, 'DOM.describeNode', { objectId });
        return typeof node.node?.backendNodeId === 'number' ? { objectId, backendNodeId: node.node.backendNodeId } : null;
      };
      const password = await fieldAt('0');
      const username = await fieldAt('1');
      // Also report username-only first-step matches. Discard these in child frames below.
      return password || username ? { kind: 'found', password, username } : { kind: 'none' };
    };
    try {
      let frame: FrameInfo = top;
      const first: Located = cross ? { kind: 'frames' } : await locate(top);
      let located: Located = first;
      if (first.kind === 'frames') {
        // Without a top password field search same-origin, same-process children supporting an isolated world in the same session.
        // For cross-origin manual login exclude top and search children matching the entry origin regardless of intermediate origins.
        // Reject multiple matching frames or multiple matches within one frame. Skip unsupported out-of-process frames where isolated world creation fails.
        const hits: { frame: FrameInfo; located: Extract<Located, { kind: 'found' }> }[] = [];
        let ambiguous = false;
        const pool = tree.all.filter(each => each.id !== top.id && each.origin === item.origin && (cross ? reachesTop(tree, each.id) : sameOriginChain(tree, each.id, item.origin))).slice(0, 16);
        if (cross && !pool.length) return { ok: false, code: 'origin-mismatch' };
        for (const child of pool) {
          let result: Located;
          try { result = await locate(child); } catch { continue; }
          if (result.kind === 'found' && result.password) hits.push({ frame: child, located: result });
          else if (result.kind === 'many') ambiguous = true;
        }
        const only = hits[0];
        if (hits.length > 1 || ambiguous) return { ok: false, code: 'no-login-field' };
        if (!only) return { ok: false, code: 'frame-unsupported' };
        frame = only.frame;
        located = only.located;
      }
      if (located.kind !== 'found') return { ok: false, code: 'no-login-field' };
      if (tab.closed || tab.suspended || tab.doc !== docAtStart) return { ok: false, code: 'changed' };
      // Reject frame changes during lookup. Current frame ID and loaderId must match the plan.
      const crossTopOrigin = cross ? top.origin : undefined;
      if (!frameHolds(await frameTreeOf(tab), { frameId: frame.id, loaderId: frame.loaderId, topFrameId: top.id, topLoaderId: top.loaderId, origin: item.origin, ...(crossTopOrigin !== undefined ? { crossTopOrigin } : {}) })) return { ok: false, code: 'changed' };
      if (located.password && unknownSecretNodes(tab)) return { ok: false, code: 'restored' };
      if (located.password && evaluatedDocument(tab)) return { ok: false, code: 'evaluated' };
      return { ok: true, plan: { item: { id: item.id, origin: item.origin, username: item.username, rev: item.rev }, frameId: frame.id, loaderId: frame.loaderId, topFrameId: top.id, topLoaderId: top.loaderId, ...(crossTopOrigin !== undefined ? { crossTopOrigin } : {}), password: located.password, username: located.username } };
    } catch { return { ok: false, code: 'no-login-field' }; }
  }

  /**
   * Prepare code fields without secrets. Require exact top securityOrigin and entry origin equality and same-origin, same-process frame chains. Exclude cross-origin frames.
   * CODE_LOCATE collects signed single and grouped candidates. Choose at execution by digit count. Return 'no-code-field' for missing or ambiguous candidates.
   */
  async function prepareCode(tab: T, itemId: string): Promise<CodePrep> {
    if (guest || tab.closed || tab.suspended) return { ok: false, code: 'unavailable' };
    const partition = tab.partition;
    const docAtStart = tab.doc;
    const [status] = await Promise.all([vault.status(), vault.load(partition)]);
    if (status.state === 'no-keyring') return { ok: false, code: 'vault-no-keyring' };
    if (status.state !== 'ready') return { ok: false, code: 'unavailable' };
    const item = vault.find(partition, itemId);
    if (!item || !item.code) return { ok: false, code: 'not-found' };
    const tree = await frameTreeOf(tab);
    const top = tree?.top;
    if (!tree || !top || !isStorableOrigin(top.origin) || top.origin !== item.origin) return { ok: false, code: 'origin-mismatch' };
    const locate = async (frame: FrameInfo): Promise<CodeLocated> => {
      const world = await sendOn(tab, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'lair-fill' });
      const found = await sendOn(tab, 'Runtime.evaluate', { expression: CODE_LOCATE, contextId: world.executionContextId, objectGroup: FILL_GROUP, returnByValue: false });
      const value = (found.result ?? {}) as Params;
      if (found.exceptionDetails) return { kind: 'none' };
      if (value.type === 'string') return { kind: value.value === 'frames' ? 'frames' : value.value === 'many' ? 'many' : 'none' };
      if (typeof value.objectId !== 'string') return { kind: 'none' };
      const props = await sendOn(tab, 'Runtime.getProperties', { objectId: value.objectId, ownProperties: true });
      const entries = (props.result ?? []) as Params[];
      const metaText = entries.find(entry => entry.name === 'meta')?.value?.value;
      const elementsId = entries.find(entry => entry.name === 'elements')?.value?.objectId;
      const meta = typeof metaText === 'string' ? readCodeMeta(metaText) : null;
      if (!meta || typeof elementsId !== 'string') return { kind: 'none' };
      const refs = await refsOf(tab, elementsId, BROWSER_FILL_LIMITS.fields);
      // Require every field node to preserve index alignment.
      if (refs.length !== meta.count) return { kind: 'none' };
      const signed = (at: { e: number; sig: string }): SignedRef => ({ ...refs[at.e]!, sig: at.sig });
      return { kind: 'found', single: meta.single ? signed(meta.single) : null, groups: meta.groups.map(group => group.map(signed)) };
    };
    try {
      let frame: FrameInfo = top;
      let located: CodeLocated = await locate(top);
      if (located.kind === 'frames') {
        const hits: { frame: FrameInfo; located: Extract<CodeLocated, { kind: 'found' }> }[] = [];
        let ambiguous = false;
        for (const child of tree.all.filter(each => each.id !== top.id && each.origin === item.origin && sameOriginChain(tree, each.id, item.origin)).slice(0, 16)) {
          let each: CodeLocated;
          try { each = await locate(child); } catch { continue; }
          if (each.kind === 'found') hits.push({ frame: child, located: each });
          else if (each.kind === 'many') ambiguous = true;
        }
        const only = hits[0];
        if (hits.length > 1 || ambiguous) return { ok: false, code: 'no-code-field' };
        if (!only) return { ok: false, code: 'frame-unsupported' };
        frame = only.frame;
        located = only.located;
      }
      if (located.kind !== 'found') return { ok: false, code: 'no-code-field' };
      if (tab.closed || tab.suspended || tab.doc !== docAtStart) return { ok: false, code: 'changed' };
      const after = await frameTreeOf(tab);
      const live = after?.all.find(each => each.id === frame.id);
      if (!after || after.top.id !== top.id || after.top.loaderId !== top.loaderId || !live || live.loaderId !== frame.loaderId || live.origin !== item.origin || !sameOriginChain(after, frame.id, item.origin)) return { ok: false, code: 'changed' };
      if (unknownSecretNodes(tab)) return { ok: false, code: 'restored' };
      if (evaluatedDocument(tab)) return { ok: false, code: 'evaluated' };
      return { ok: true, plan: { item: { id: item.id, origin: item.origin, username: item.username, rev: item.rev }, frameId: frame.id, loaderId: frame.loaderId, topFrameId: top.id, topLoaderId: top.loaderId, single: located.single, groups: located.groups } };
    } catch { return { ok: false, code: 'no-code-field' }; }
  }

  /** Compare field and top frame IDs, loaderIds, origins and same-origin chain with the planned frame tree. */
  async function framesHold(tab: T, guard: FrameGuard): Promise<boolean> {
    const now = await frameTreeOf(tab);
    const target = now?.all.find(each => each.id === guard.frameId);
    return now !== null && now.top.id === guard.topFrameId && now.top.loaderId === guard.topLoaderId && now.top.origin === guard.origin
      && target !== undefined && target.loaderId === guard.loaderId && target.origin === guard.origin && sameOriginChain(now, guard.frameId, guard.origin);
  }

  /**
   * Clear one field, dispatch events, DOM.focus, recheck, insert and verify before proceeding to the next field.
   * recheck verifies the caller's document, generation and entry rev. Only insertion itself is awaited after the final check.
   * For code and profile sig verify the node signature before clearing and again after clearing and DOM.focus immediately before insertion. Return 'changed' without retry on mismatch.
   * For login username and password type lists check input type membership at both points.
   */
  async function putText(tab: T, field: FieldRef, text: string, guard: FrameGuard, recheck: () => FillCode | null, sig?: string | readonly string[], secretAttempt?: string | null, wholeText = text): Promise<FillCode | null> {
    const start = recheck();
    if (start) return start;
    const signatureHolds = async (): Promise<boolean> => {
      if (sig === undefined) return true;
      const read = await sendOn(tab, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: typeof sig === 'string' ? SIGNATURE_OF : INPUT_TYPE_OF, returnByValue: true });
      if (read.exceptionDetails) return false;
      return typeof sig === 'string' ? read.result?.value === sig : sig.includes(String(read.result?.value));
    };
    try { if (!(await signatureHolds())) return 'changed'; } catch { return 'changed'; }
    try { await sendOn(tab, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: CLEAR_FIELD, returnByValue: true }); } catch { return 'changed'; }
    try { await sendOn(tab, 'DOM.focus', { backendNodeId: field.backendNodeId }); } catch { return 'changed'; }
    let holds = false;
    let protectedFrames: FrameInfo[] = [];
    // Cross-origin manual login cannot read parent documents. Check activeElement inside the frame and each active owning iframe via CDP.
    const cross = guard.crossTopOrigin !== undefined;
    try {
      const [focus, now, same] = await Promise.all([
        sendOn(tab, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: cross ? FIELD_FOCUS : FOCUS_CHECK, returnByValue: true }),
        frameTreeOf(tab),
        signatureHolds(),
      ]);
      if (secretAttempt !== undefined && now) protectedFrames = now.all;
      holds = same && focus.result?.value === true && !focus.exceptionDetails && now !== null && frameHolds(now, guard);
      if (holds && cross && now) holds = await ownersFocused((method, params) => sendOn(tab, method, params), now, guard.frameId, FILL_GROUP);
      // Parent CDP waits may allow child document or focus changes. Recheck cross-origin field focus and frame tree with no subsequent await.
      if (holds && cross) {
        const [again, tree, still] = await Promise.all([sendOn(tab, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: FIELD_FOCUS, returnByValue: true }), frameTreeOf(tab), signatureHolds()]);
        if (secretAttempt !== undefined && tree) protectedFrames = tree.all;
        holds = still && again.result?.value === true && !again.exceptionDetails && tree !== null && frameHolds(tree, guard);
      }
    } catch { return 'changed'; }
    // No await between this check and the input command.
    const last = recheck();
    if (!holds || last) return last ?? 'changed';
    if (secretAttempt !== undefined) {
      if (unknownSecretNodes(tab)) return 'restored';
      if (!recordSecret(tab, guard, field.backendNodeId, text, secretAttempt, wholeText, protectedFrames)) return 'evaluated';
      // Tab-wide Input.insertText could write to an unintended field if focus shifts between CDP calls.
      // Recheck focus on the selected isolated-world node and issue the Chromium editing command in the same execution.
      try {
        const inserted = await settleSecretWrite(tab, sendOn(tab, 'Runtime.callFunctionOn', {
          objectId: field.objectId, arguments: [{ value: text }, { value: Array.isArray(sig) ? sig : null }], returnByValue: true,
          // For type lists recheck input type during the write itself to prevent secret entry after a type change during CDP waits.
          functionDeclaration: `function (text, types) {
            if (!this.isConnected || this.ownerDocument !== document || document.activeElement !== this) return false;
            if (types && !(this instanceof HTMLInputElement && types.includes((this.type || 'text').toLowerCase()))) return false;
            return document.execCommand('insertText', false, text) && this.value === text;
          }`,
        }));
        return !inserted.exceptionDetails && inserted.result?.value === true ? null : 'uncertain';
      } catch { return 'uncertain'; }
    }
    try { await sendOn(tab, 'Input.insertText', { text }); } catch { return 'uncertain'; }
    try {
      const after = await sendOn(tab, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: VALUE_LENGTH, returnByValue: true });
      return after.result?.value === text.length ? null : 'uncertain';
    } catch { return 'uncertain'; }
  }

  /**
   * Prepare vault login origin and fields, decrypt, clear and dispatch input in isolation without secrets, DOM.focus, recheck, enter password and verify.
   * Fill username first when present. Mark app input via dispatching and agentInputs. Even manual autofill leaves humanGen unchanged.
   * Only await insertion itself after final checks. Atomicity is not guaranteed. Return 'uncertain' without retry on doubt.
   * Keep secrets out of CDP errors and logs. expect binds the approved attempt, entry rev and password field ID.
   */
  async function fillLogin(tab: T, itemId: string, actor: 'human' | 'agent', expect?: FillExpect, ctx?: C): Promise<FillDone> {
    if (filling.has(tab.info.id)) return { ok: false, code: 'changed' };
    filling.add(tab.info.id);
    try {
      const prep = await prepareFill(tab, itemId);
      if (!prep.ok) return prep;
      const { plan } = prep;
      const passwordRef = plan.password;
      // For username-only first steps both manual and AI fills enter only the username. Skip empty stored usernames.
      if (!passwordRef && (!plan.username || !plan.item.username)) return { ok: false, code: 'no-login-field' };
      if (actor === 'agent' && (!expect || expect.rev !== plan.item.rev || expect.frameId !== plan.frameId || expect.loaderId !== plan.loaderId
        || expect.topFrameId !== plan.topFrameId || expect.topLoaderId !== plan.topLoaderId
        || expect.password !== (passwordRef?.backendNodeId ?? null) || expect.username !== (plan.username?.backendNodeId ?? null))) return { ok: false, code: 'changed' };
      const docAtStart = expect?.doc ?? tab.doc;
      /** Recheck cancellation, takeover, human control, generation, document and entry rev. Throw AgentAbort on cancellation or timeout to stop filling. */
      const recheck = (): FillCode | null => {
        ctx?.check();
        if (tab.closed || tab.suspended || tab.doc !== docAtStart) return 'changed';
        if (passwordRef && evaluatedDocument(tab)) return 'evaluated';
        if (actor === 'agent' && expect && (tab.info.takeover || tab.userTurn || tab.human || tab.shareGen !== expect.shareGen || tab.humanGen !== expect.humanGen)) return 'changed';
        const live = vault.find(tab.partition, itemId);
        return live && live.rev === plan.item.rev && live.origin === plan.item.origin ? null : 'changed';
      };
      const before = recheck();
      if (before) return { ok: false, code: before };
      // Skip reveal for username-only plans since no password decryption is needed.
      let secret = '';
      if (passwordRef) {
        const revealed = await vault.reveal(tab.partition, itemId, plan.item.rev);
        if (!revealed.ok) {
          const code: FillCode = revealed.reason === 'no-keyring' ? 'vault-no-keyring' : revealed.reason === 'changed' ? 'changed' : revealed.reason === 'not-found' ? 'not-found'
            : revealed.reason === 'no-password' ? 'no-password' : revealed.reason === 'decrypt-failed' ? 'decrypt-failed' : 'unavailable';
          return { ok: false, code };
        }
        secret = revealed.secret;
        // On changes during decryption enter no secret characters.
        const decrypted = recheck();
        if (decrypted) return { ok: false, code: decrypted };
      }
      const guard: FrameGuard = { frameId: plan.frameId, loaderId: plan.loaderId, topFrameId: plan.topFrameId, topLoaderId: plan.topLoaderId, origin: plan.item.origin, ...(plan.crossTopOrigin !== undefined ? { crossTopOrigin: plan.crossTopOrigin } : {}) };
      beginAgentInput(tab);
      tab.typedDoc = tab.doc; // Protect unsubmitted autofilled forms from automatic suspension like manual input.
      tab.agentInputs++;
      tab.humanRight = null;
      try {
        if (plan.username && plan.item.username) {
          const failed = await putText(tab, plan.username, plan.item.username, guard, recheck, LOGIN_USER_TYPES);
          if (failed) return { ok: false, code: failed };
        }
        if (passwordRef) {
          const failed = await putText(tab, passwordRef, secret, guard, recheck, PASSWORD_TYPES, expect?.attempt ?? null);
          if (failed) return { ok: false, code: failed };
        }
      } finally { graceDispatch(tab); }
      void vault.touch(tab.partition, itemId);
      return { ok: true, username: maskUsername(plan.item.username) };
    } finally {
      filling.delete(tab.info.id);
      releaseFill(tab);
    }
  }

  /**
   * Locate two-factor fields, check agent approval expectations, decrypt configuration and match field count and capacity to digit count.
   * Wait for the next step near expiry. Generate once immediately before entry, fill in order and verify lengths. Stop with 'uncertain' without retry on mismatch.
   * Successful entry does not guarantee authentication. Keep the code generation key local.
   */
  async function fillCode(tab: T, itemId: string, actor: 'human' | 'agent', expect?: CodeExpect, ctx?: C): Promise<FillDone> {
    if (filling.has(tab.info.id)) return { ok: false, code: 'changed' };
    filling.add(tab.info.id);
    try {
      const prep = await prepareCode(tab, itemId);
      if (!prep.ok) return prep;
      const { plan } = prep;
      if (actor === 'agent' && (!expect || expect.rev !== plan.item.rev || expect.frameId !== plan.frameId || expect.loaderId !== plan.loaderId
        || expect.topFrameId !== plan.topFrameId || expect.topLoaderId !== plan.topLoaderId
        || !codeCandidatesMatch(expect, plan))) return { ok: false, code: 'changed' };
      const docAtStart = expect?.doc ?? tab.doc;
      const recheck = (): FillCode | null => {
        ctx?.check();
        if (tab.closed || tab.suspended || tab.doc !== docAtStart) return 'changed';
        if (evaluatedDocument(tab)) return 'evaluated';
        if (actor === 'agent' && expect && (tab.info.takeover || tab.userTurn || tab.human || tab.shareGen !== expect.shareGen || tab.humanGen !== expect.humanGen)) return 'changed';
        const live = vault.find(tab.partition, itemId);
        return live && live.rev === plan.item.rev && live.origin === plan.item.origin ? null : 'changed';
      };
      const before = recheck();
      if (before) return { ok: false, code: before };
      const revealed = await vault.revealCode(tab.partition, itemId, plan.item.rev);
      if (!revealed.ok) {
        const code: FillCode = revealed.reason === 'no-keyring' ? 'vault-no-keyring' : revealed.reason === 'changed' ? 'changed' : revealed.reason === 'not-found' || revealed.reason === 'no-code' ? 'not-found'
          : revealed.reason === 'decrypt-failed' ? 'decrypt-failed' : 'unavailable';
        return { ok: false, code };
      }
      const config = revealed.config;
      const decrypted = recheck();
      if (decrypted) return { ok: false, code: decrypted };
      // Prefer one field with absent or sufficient maxlength. Otherwise require exactly one group matching the digit count. Skip ambiguous matches.
      const fields = pickCodeFields(plan, config.digits);
      if (!fields) return { ok: false, code: 'no-code-field' };
      // Wait for the next step near code rotation and recheck afterward.
      const left = secondsLeft(config, Date.now());
      if (left < CODE_MIN_SECONDS) {
        await wait(tab, left * 1000 + 250);
        const waited = recheck();
        if (waited) return { ok: false, code: waited };
      }
      const code = totpCode(config, Date.now());
      const guard: FrameGuard = { frameId: plan.frameId, loaderId: plan.loaderId, topFrameId: plan.topFrameId, topLoaderId: plan.topLoaderId, origin: plan.item.origin };
      beginAgentInput(tab);
      tab.typedDoc = tab.doc; // Protect unsubmitted autofilled forms from automatic suspension like manual input.
      tab.agentInputs++;
      tab.humanRight = null;
      try {
        if (fields.length === 1) {
          const failed = await putText(tab, fields[0]!, code, guard, recheck, fields[0]!.sig, expect?.attempt ?? null);
          if (failed) return { ok: false, code: failed };
        } else {
          for (let at = 0; at < fields.length; at++) {
            const failed = await putText(tab, fields[at]!, code.charAt(at), guard, recheck, fields[at]!.sig, expect?.attempt ?? null, code);
            if (failed) return { ok: false, code: failed };
          }
        }
      } finally { graceDispatch(tab); }
      void vault.touch(tab.partition, itemId);
      return { ok: true, username: maskUsername(plan.item.username) };
    } finally {
      filling.delete(tab.info.id);
      releaseFill(tab);
    }
  }

  /** Validate locator meta and return null for malformed data. */
  function readMeta(text: string): { holder: boolean; lang: string; focus: number; sections: { kind: BrowserFillSection; fields: { e: number; kind: BrowserProfileKind; conv: ProfileConv; tier: 1 | 2 | 3; name: string; sig: string }[] }[] } | null {
    try {
      const raw = JSON.parse(text) as Params | null;
      if (!raw || typeof raw !== 'object') return null;
      if (raw.holder === true) return { holder: true, lang: '', focus: -1, sections: [] };
      if (!Array.isArray(raw.sections) || raw.sections.length > BROWSER_FILL_LIMITS.fields) return null;
      const sections: NonNullable<ReturnType<typeof readMeta>>['sections'] = [];
      for (const section of raw.sections as Params[]) {
        if (!(BROWSER_FILL_SECTIONS as readonly string[]).includes(section.kind) || !Array.isArray(section.fields)) return null;
        const fields: (typeof sections)[number]['fields'] = [];
        for (const field of section.fields as Params[]) {
          if (!Number.isInteger(field.e) || !(BROWSER_PROFILE_KINDS as readonly string[]).includes(field.kind) || !PROFILE_CONVS.includes(field.conv)
            || (field.tier !== 1 && field.tier !== 2 && field.tier !== 3) || typeof field.name !== 'string' || typeof field.sig !== 'string' || field.sig.length > SIGNATURE_LIMIT) return null;
          fields.push({ e: field.e, kind: field.kind, conv: field.conv, tier: field.tier, name: field.name.slice(0, BROWSER_FILL_LIMITS.label).replace(/[\uD800-\uDBFF]$/, ''), sig: field.sig });
        }
        sections.push({ kind: section.kind as BrowserFillSection, fields });
      }
      return { holder: false, lang: typeof raw.lang === 'string' ? raw.lang.slice(0, 20) : '', focus: Number.isInteger(raw.focus) ? raw.focus : -1, sections };
    } catch { return null; }
  }

  /**
   * Plan profile filling without secrets in the focused frame or top by default. Require same-origin, same-process chains. Cross-origin frames yield 'frame-unsupported'.
   * Exclude missing values via plaintext kinds without decryption. Release call-scoped FILL_GROUP objectIds via releaseFill when done.
   */
  async function buildProfilePlan(tab: T, profileId: string): Promise<ProfileBuilt> {
    if (guest || tab.closed || tab.suspended) return { ok: false, code: 'unavailable' };
    const partition = tab.partition;
    const docAtStart = tab.doc;
    const [status] = await Promise.all([vault.status(), vault.load(partition)]);
    if (status.state === 'no-keyring') return { ok: false, code: 'no-keyring' };
    if (status.state !== 'ready') return { ok: false, code: 'unavailable' };
    const profile = vault.findProfile(partition, profileId);
    if (!profile) return { ok: false, code: 'not-found' };
    const tree = await frameTreeOf(tab);
    const top = tree?.top;
    // Profile fill accepts HTTPS and loopback HTTP only. Broader HTTP support applies only to login storage.
    if (!tree || !top || !isStorableOrigin(top.origin) || isPlainHttpOrigin(top.origin)) return { ok: false, code: 'origin-mismatch' };
    try {
      let frame: FrameInfo = top;
      let meta: NonNullable<ReturnType<typeof readMeta>> | null = null;
      let refs: FieldRef[] = [];
      for (let depth = 0; depth < 16 && !meta; depth++) {
        let world: Params;
        try { world = await sendOn(tab, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'lair-fill' }); } catch { return { ok: false, code: frame === top ? 'no-field' : 'frame-unsupported' }; }
        const found = await sendOn(tab, 'Runtime.evaluate', { expression: PROFILE_LOCATE, contextId: world.executionContextId, objectGroup: FILL_GROUP, returnByValue: false });
        const value = (found.result ?? {}) as Params;
        if (found.exceptionDetails || typeof value.objectId !== 'string') return { ok: false, code: 'no-field' };
        const props = await sendOn(tab, 'Runtime.getProperties', { objectId: value.objectId, ownProperties: true });
        const entries = (props.result ?? []) as Params[];
        const metaText = entries.find(entry => entry.name === 'meta')?.value?.value;
        const elementsId = entries.find(entry => entry.name === 'elements')?.value?.objectId;
        const read = typeof metaText === 'string' ? readMeta(metaText) : null;
        if (!read || typeof elementsId !== 'string') return { ok: false, code: 'no-field' };
        const nodes = await refsOf(tab, elementsId, BROWSER_FILL_LIMITS.fields);
        if (read.holder) {
          // Descend into the focused iframe only along a same-origin chain.
          const owner = nodes[0] ? await sendOn(tab, 'DOM.describeNode', { objectId: nodes[0].objectId }) : null;
          const childId = typeof owner?.node?.frameId === 'string' ? owner.node.frameId : '';
          const child = tree.all.find(each => each.id === childId);
          if (!child || !sameOriginChain(tree, child.id, top.origin)) return { ok: false, code: 'frame-unsupported' };
          frame = child;
          continue;
        }
        meta = read;
        refs = nodes;
      }
      if (!meta) return { ok: false, code: 'frame-unsupported' };
      if (tab.closed || tab.suspended || tab.doc !== docAtStart) return { ok: false, code: 'changed' };
      const after = await frameTreeOf(tab);
      const live = after?.all.find(each => each.id === frame.id);
      if (!after || after.top.id !== top.id || after.top.loaderId !== top.loaderId || !live || live.loaderId !== frame.loaderId || live.origin !== top.origin || !sameOriginChain(after, frame.id, top.origin)) return { ok: false, code: 'changed' };
      const have = new Set<BrowserProfileKind>(profile.kinds);
      const sections: ProfileSection[] = [];
      let focus = -1;
      meta.sections.forEach((section, original) => {
        const fields: ProfileField[] = [];
        for (const field of section.fields) {
          const ref = refs[field.e];
          if (!ref || !needKinds(field).some(kind => have.has(kind))) continue;
          fields.push({ nodeId: ref.backendNodeId, objectId: ref.objectId, kind: field.kind, conv: field.conv, tier: field.tier, name: field.name, sig: field.sig });
        }
        if (!fields.length) return;
        if (original === meta!.focus) focus = sections.length;
        sections.push({ kind: section.kind, fields });
      });
      if (!sections.length) return { ok: false, code: 'no-field' };
      return { ok: true, plan: { partition, profile: { id: profile.id, rev: profile.rev, kinds: [...profile.kinds] }, origin: top.origin, topFrameId: top.id, topLoaderId: top.loaderId,
        frameId: frame.id, loaderId: frame.loaderId, lang: meta.lang, focus, sections } };
    } catch { return { ok: false, code: 'no-field' }; }
  }

  /** Hash scope, profile ID and rev, frame, origin, section type and selected field nodes, kinds, conversions and signatures. Exclude page field names. */
  function planHash(plan: ProfilePlan, kind: BrowserFillSection, fields: ProfileField[]): string {
    return createHash('sha256').update(JSON.stringify({ v: 1, part: 'profile', partition: plan.partition, profile: [plan.profile.id, plan.profile.rev],
      top: [plan.topFrameId, plan.topLoaderId], frame: [plan.frameId, plan.loaderId], origin: plan.origin, section: kind,
      fields: fields.map(field => [field.nodeId, field.kind, field.conv, field.sig]) })).digest('hex');
  }
  /** Unique required field kinds present in the profile. */
  function fillKinds(plan: ProfilePlan, fields: ProfileField[]): BrowserProfileKind[] {
    const kinds = new Set<BrowserProfileKind>();
    for (const field of fields) for (const kind of needKinds(field)) if (plan.profile.kinds.includes(kind)) kinds.add(kind);
    return BROWSER_PROFILE_KINDS.filter(kind => kinds.has(kind));
  }
  /** Field text or null without a value. Prepare select arguments separately. */
  function textFor(field: ProfileField, values: PreviewProfileValues, lang: string): string | null {
    if (field.conv === 'plain') return values[field.kind]?.trim() || null;
    if (field.conv === 'street-lines' || field.conv === 'street-join') {
      const parts = [values['address-line1'], values['address-line2']].map(each => each?.trim()).filter((each): each is string => !!each);
      return parts.length ? parts.join(field.conv === 'street-lines' ? '\n' : ', ') : null;
    }
    if (field.conv === 'country-name') {
      const code = values.country?.trim();
      return code ? regionNames(code, [lang || 'en', 'en'])[0] ?? null : null;
    }
    return null;
  }
  /** Candidate option values and labels for select or null without a value. */
  function pickArgs(field: ProfileField, values: PreviewProfileValues, lang: string): { codes: string[]; names: string[] } | null {
    if (field.kind === 'country') {
      const code = values.country?.trim();
      return code ? { codes: [code], names: regionNames(code, [lang || 'en', 'en', uiLanguage()]) } : null;
    }
    const value = values[field.kind]?.trim();
    return value ? { codes: [value], names: [value] } : null;
  }

  /**
   * Use the fresh plan and ascending field indices (picks) in section. Decrypt and verify each field signature.
   * Follow login input steps for input and textarea. Pass select choices as isolated-world arguments. Stop on 'uncertain'.
   */
  async function runProfileFill(tab: T, actor: 'human' | 'agent', plan: ProfilePlan, sectionIndex: number, picks: number[], expect?: ProfileExpect, ctx?: C): Promise<ProfileDone> {
    if (filling.has(tab.info.id)) return { ok: false, code: 'changed' };
    filling.add(tab.info.id);
    try {
      const section = plan.sections[sectionIndex];
      const fields = section ? picks.map(at => section.fields[at]) : [];
      if (!section || !fields.length || fields.some(field => !field)) return { ok: false, code: 'no-field' };
      const docAtStart = expect?.doc ?? tab.doc;
      const recheck = (): FillCode | null => {
        ctx?.check();
        if (tab.closed || tab.suspended || tab.doc !== docAtStart) return 'changed';
        if (actor === 'agent' && expect && (tab.info.takeover || tab.userTurn || tab.human || tab.shareGen !== expect.shareGen || tab.humanGen !== expect.humanGen)) return 'changed';
        const live = vault.findProfile(tab.partition, plan.profile.id);
        return live && live.rev === plan.profile.rev ? null : 'changed';
      };
      const before = recheck();
      if (before) return { ok: false, code: before };
      const revealed = await vault.revealProfile(tab.partition, plan.profile.id, plan.profile.rev);
      if (!revealed.ok) {
        const code: FillCode = revealed.reason === 'no-keyring' ? 'no-keyring' : revealed.reason === 'changed' ? 'changed' : revealed.reason === 'not-found' ? 'not-found'
          : revealed.reason === 'decrypt-failed' ? 'decrypt-failed' : 'unavailable';
        return { ok: false, code };
      }
      const values = revealed.values;
      const decrypted = recheck();
      if (decrypted) return { ok: false, code: decrypted };
      const guard: FrameGuard = { frameId: plan.frameId, loaderId: plan.loaderId, topFrameId: plan.topFrameId, topLoaderId: plan.topLoaderId, origin: plan.origin };
      let count = 0;
      beginAgentInput(tab);
      tab.typedDoc = tab.doc; // Protect unsubmitted autofilled forms from automatic suspension like manual input.
      tab.agentInputs++;
      tab.humanRight = null;
      try {
        for (const field of fields as ProfileField[]) {
          const step = recheck();
          if (step) return count ? { ok: false, code: 'uncertain' } : { ok: false, code: step };
          // Recheck tag, type, autocomplete, name, id, maxLength and all select options against the planned signature immediately before writing.
          // putText checks before clearing and after DOM.focus just before input. Selection requires a matching signature inside the selection function.
          if (field.conv === 'select') {
            const args = pickArgs(field, values, plan.lang);
            if (!args) continue;
            if (!(await framesHold(tab, guard))) return count ? { ok: false, code: 'uncertain' } : { ok: false, code: 'changed' };
            const last = recheck();
            if (last) return count ? { ok: false, code: 'uncertain' } : { ok: false, code: last };
            let state: unknown;
            let index: unknown;
            try {
              const done = await sendOn(tab, 'Runtime.callFunctionOn', { objectId: field.objectId, functionDeclaration: SELECT_PICK,
                arguments: [{ value: args.codes }, { value: args.names }, { value: field.sig }], returnByValue: true });
              const picked = (done.exceptionDetails ? null : done.result?.value) as Params | null;
              state = picked?.state;
              index = picked?.index;
            } catch { return { ok: false, code: 'uncertain' }; }
            if (state === 'changed') return count ? { ok: false, code: 'uncertain' } : { ok: false, code: 'changed' };
            if (state === 'none') continue;
            // Require the chosen index to fall within the planned option list.
            if (state !== 'ok' || !Number.isInteger(index) || (index as number) < 0 || (index as number) >= selectOptionCount(field.sig)) return { ok: false, code: 'uncertain' };
            count++;
            continue;
          }
          const text = textFor(field, values, plan.lang);
          if (!text) continue;
          const failed = await putText(tab, { objectId: field.objectId, backendNodeId: field.nodeId }, text, guard, recheck, field.sig);
          if (failed) return count && failed !== 'uncertain' ? { ok: false, code: 'uncertain' } : { ok: false, code: failed };
          count++;
        }
      } finally { graceDispatch(tab); }
      if (!count) return { ok: false, code: 'no-field' };
      void vault.touchProfile(tab.partition, plan.profile.id);
      return { ok: true, count };
    } finally {
      filling.delete(tab.info.id);
    }
  }

  // Keep up to 16 single-use manual previews in memory for 2 minutes. Clear on tab close and prune on insertion and retrieval without timers.
  function dropPlans(tabId: string): void {
    for (const [id, stored] of plans) if (stored.tabId === tabId) plans.delete(id);
    releaseTimers(tabId);
  }
  function dispose(): void {
    plans.clear();
    for (const tabId of [...held.keys()]) releaseTimers(tabId);
  }
  function storePlan(tabId: string, plan: ProfilePlan): string {
    const now = Date.now();
    for (const [id, stored] of plans) if (now - stored.at > PLAN_TTL_MS) plans.delete(id);
    while (plans.size >= PLAN_LIMIT) {
      const oldest = plans.keys().next().value;
      if (oldest === undefined) break;
      plans.delete(oldest);
    }
    const planId = randomUUID();
    // Store copies without objectId and resolve fresh IDs at fill time.
    plans.set(planId, { tabId, at: now, plan: { ...plan, sections: plan.sections.map(section => ({ kind: section.kind, fields: section.fields.map(field => ({ ...field, objectId: '' })) })) } });
    return planId;
  }
  function takePlan(planId: string, tabId: string): ProfilePlan | null {
    const stored = plans.get(planId);
    plans.delete(planId);
    return stored && stored.tabId === tabId && Date.now() - stored.at <= PLAN_TTL_MS ? stored.plan : null;
  }

  async function profileFillPreview(tab: T, profileId: string): Promise<PreviewFillPreview | { error: string }> {
    try {
      const built = await buildProfilePlan(tab, profileId);
      if (!built.ok) return { error: built.code };
      const { plan } = built;
      const planId = storePlan(tab.info.id, plan);
      return {
        planId, origin: plan.origin,
        sections: plan.sections.map(section => ({ kind: section.kind, fields: section.fields.map(field => ({ kind: field.kind, name: field.name, guessed: field.tier === 3 })) })),
        chosen: plan.focus >= 0 ? plan.focus : 0,
      };
    } finally { releaseFill(tab); }
  }

  async function profileFill(tab: T, planId: string, section: number, on: number[]): Promise<PreviewFillResult> {
    const stored = takePlan(planId, tab.info.id);
    if (!stored) return { ok: false, code: 'expired' };
    const chosen = stored.sections[section];
    const picks = [...new Set(on)].sort((a, b) => a - b);
    if (!chosen || !picks.length || picks.some(at => at >= chosen.fields.length)) return { ok: false, code: 'no-field' };
    try {
      const built = await buildProfilePlan(tab, stored.profile.id);
      if (!built.ok) return { ok: false, code: built.code };
      const { plan } = built;
      // Rediscovered field nodes, kinds, conversions and signatures must match the preview.
      const now = plan.sections[section];
      const same = plan.profile.rev === stored.profile.rev && plan.origin === stored.origin && plan.topFrameId === stored.topFrameId && plan.topLoaderId === stored.topLoaderId
        && plan.frameId === stored.frameId && plan.loaderId === stored.loaderId && plan.sections.length === stored.sections.length
        && now !== undefined && now.kind === chosen.kind && now.fields.length === chosen.fields.length
        && now.fields.every((field, at) => { const before = chosen.fields[at]!; return field.nodeId === before.nodeId && field.kind === before.kind && field.conv === before.conv && field.sig === before.sig; });
      if (!same) return { ok: false, code: 'changed' };
      const done = await runProfileFill(tab, 'human', plan, section, picks);
      return done.ok ? { ok: true, count: done.count } : { ok: false, code: done.code };
    } finally { releaseFill(tab); }
  }

  /** browser_logins lists saved top-origin login IDs, masked usernames, contents and last use. Exclude secrets and page details. */
  async function loginsForAgent(call: BrowserCall, tab: T, ctx: C): Promise<BrowserResult> {
    const tree = guest ? null : await frameTreeOf(tab);
    ctx.check();
    const frame = tree?.top ?? null;
    const origin = frame && isStorableOrigin(frame.origin) ? frame.origin : '';
    const shown = origin || originOf(tab.info.url);
    // Up to 8 distinct same-session child origins differing from top.
    const frameOrigins = tree && frame ? [...new Set(tree.all.filter(each => each.id !== frame.id && reachesTop(tree, each.id) && each.origin !== frame.origin && isStorableOrigin(each.origin)).map(each => each.origin))].slice(0, 8) : [];
    if (!origin && !frameOrigins.length) return result(call, 'done', engineText(RT.loginsNone, ctx.language)(shown), { tabId: tab.info.id });
    await vault.load(tab.partition);
    const found = origin ? vault.matches(tab.partition, origin) : [];
    const sections: string[] = found.length ? [engineText(RT.loginsList, ctx.language)(origin, loginLines(found, ctx.language))] : [];
    for (const each of frameOrigins) {
      const inFrame = vault.matches(tab.partition, each);
      if (inFrame.length) sections.push(engineText(RT.loginsFrameList, ctx.language)(each, loginLines(inFrame, ctx.language)));
    }
    if (!sections.length) return result(call, 'done', engineText(RT.loginsNone, ctx.language)(shown), { tabId: tab.info.id });
    return result(call, 'done', sections.join('\n\n'), { tabId: tab.info.id });
  }

  /**
   * Without grant request human approval via needs-approval with kind credential and no image. Bind the token to attempt, tab, document, frame, generation,
   * partition, entry ID and rev, top origin and located backendNodeId. Consume grant once and skip execution on takeover, human control or mismatch.
   */
  async function fillLoginForAgent(call: BrowserCall, tab: T, ctx: C, action: Extract<BrowserAction, { op: 'fill-login' }>): Promise<BrowserResult> {
    if (action.part === 'code') return fillCodeForAgent(call, tab, ctx, action);
    const granted = action.grant;
    const dropGrant = (): void => { if (granted !== undefined) riskTokens.drop(granted); };
    const refuse = (code: FillCode): BrowserResult => {
      dropGrant();
      return result(call, code === 'changed' ? 'stale' : 'refused', engineText(FILL_TEXT[code], ctx.language), { tabId: tab.info.id });
    };
    const prep = await prepareFill(tab, action.id);
    releaseFill(tab);
    if (!prep.ok) return refuse(prep.code);
    ctx.check();
    const { plan } = prep;
    // Fill only the username on first-step plans. Both approval and execution must lack a password field (password: null below).
    if (!plan.password && (!plan.username || !plan.item.username)) return refuse('no-login-field');
    const expected: RiskTokenRecord = { attempt: attemptKeyOf(call), tabId: tab.info.id, doc: tab.doc, frame: `${plan.topFrameId}|${plan.topLoaderId}|${plan.frameId}|${plan.loaderId}`, shareGen: tab.shareGen, humanGen: tab.humanGen,
      action: `fill-login|${tab.partition}|${plan.item.id}`, target: `${plan.item.rev}|${plan.item.origin}|#${plan.password?.backendNodeId ?? '-'}|#${plan.username?.backendNodeId ?? '-'}`, risks: 'credential' };
    // fillLogin stops with 'changed' if any approval-bound expectation changes during filling.
    const approved: FillExpect = { attempt: expected.attempt, rev: plan.item.rev, shareGen: tab.shareGen, humanGen: tab.humanGen, doc: tab.doc, frameId: plan.frameId, loaderId: plan.loaderId,
      topFrameId: plan.topFrameId, topLoaderId: plan.topLoaderId, password: plan.password?.backendNodeId ?? null, username: plan.username?.backendNodeId ?? null };
    // Skip the card for allow or site with saved credential consent. Keep document, frame, vault entry and generation checks.
    const open = granted === undefined && grantsCover(plan.item.origin, ['credential'], call.actionGrants, call.riskModes);
    if (granted === undefined && !open) {
      // For framed fills show both origins on the card using origin for the target frame and url for the top origin.
      const risk: BrowserRisk = { risks: ['credential'], op: 'fill-login', token: riskTokens.issue(expected), origin: plan.item.origin, url: plan.crossTopOrigin ?? plan.item.origin,
        target: { role: 'login', name: maskUsername(plan.item.username) }, ...(isPlainHttpOrigin(plan.item.origin) ? { insecure: true } : {}) };
      return result(call, 'needs-approval', engineText(RT.riskNeedsApproval, ctx.language)('credential'), { tabId: tab.info.id, risk });
    }
    const matched = open || (granted !== undefined && riskTokens.take(granted, expected));
    if (tab.info.takeover || tab.userTurn || tab.human || !matched) return refuse('changed');
    const done = await fillLogin(tab, action.id, 'agent', approved, ctx);
    if (!done.ok) return refuse(done.code);
    const filled = engineText(RT.fillLoginDone, ctx.language)(done.username);
    return result(call, 'done', plan.crossTopOrigin === undefined ? filled : `${engineText(RT.fillLoginInFrame, ctx.language)(plan.item.origin)} ${filled}`, { tabId: tab.info.id });
  }

  /**
   * browser_fill_login part 'code' follows login approval with token action fill-code|<partition>|<id>
   * and target <rev>|<origin>|<single node or ->|<comma-separated nodes per group>|<SHA-256 of all candidate signatures>.
   * Show only origin, masked username and maximum candidate field count on the approval card. Exclude codes and keys.
   */
  async function fillCodeForAgent(call: BrowserCall, tab: T, ctx: C, action: Extract<BrowserAction, { op: 'fill-login' }>): Promise<BrowserResult> {
    const granted = action.grant;
    const refuse = (code: FillCode): BrowserResult => {
      if (granted !== undefined) riskTokens.drop(granted);
      return result(call, code === 'changed' ? 'stale' : 'refused', engineText(FILL_TEXT[code], ctx.language), { tabId: tab.info.id });
    };
    const prep = await prepareCode(tab, action.id);
    releaseFill(tab);
    if (!prep.ok) return refuse(prep.code);
    ctx.check();
    const { plan } = prep;
    const single = plan.single?.backendNodeId ?? null;
    const groups = plan.groups.map(group => group.map(field => field.backendNodeId));
    const sigs = codeSigHash(plan.single, plan.groups);
    const expected: RiskTokenRecord = { attempt: attemptKeyOf(call), tabId: tab.info.id, doc: tab.doc, frame: `${plan.topFrameId}|${plan.topLoaderId}|${plan.frameId}|${plan.loaderId}`, shareGen: tab.shareGen, humanGen: tab.humanGen,
      action: `fill-code|${tab.partition}|${plan.item.id}`,
      target: `${plan.item.rev}|${plan.item.origin}|${single === null ? '-' : `#${single}`}|${groups.map(group => group.map(node => `#${node}`).join('')).join(',')}|${sigs}`, risks: 'credential' };
    const approved: CodeExpect = { attempt: expected.attempt, rev: plan.item.rev, shareGen: tab.shareGen, humanGen: tab.humanGen, doc: tab.doc, frameId: plan.frameId, loaderId: plan.loaderId,
      topFrameId: plan.topFrameId, topLoaderId: plan.topLoaderId, single, groups, sigs };
    const open = granted === undefined && grantsCover(plan.item.origin, ['credential'], call.actionGrants, call.riskModes);
    if (granted === undefined && !open) {
      const count = Math.max(single === null ? 0 : 1, ...groups.map(group => group.length));
      const risk: BrowserRisk = { risks: ['credential'], op: 'fill-code', token: riskTokens.issue(expected), origin: plan.item.origin, url: plan.item.origin,
        fill: { part: 'code', kinds: [], count }, target: { role: 'login', name: maskUsername(plan.item.username) }, ...(isPlainHttpOrigin(plan.item.origin) ? { insecure: true } : {}) };
      return result(call, 'needs-approval', engineText(RT.riskNeedsApproval, ctx.language)('credential'), { tabId: tab.info.id, risk });
    }
    const matched = open || (granted !== undefined && riskTokens.take(granted, expected));
    if (tab.info.takeover || tab.userTurn || tab.human || !matched) return refuse('changed');
    const done = await fillCode(tab, action.id, 'agent', approved, ctx);
    if (!done.ok) return refuse(done.code);
    return result(call, 'done', engineText(RT.fillCodeDone, ctx.language)(done.username), { tabId: tab.info.id });
  }

  /** Share one ordering for browser_profiles and approval card Profile N labels. */
  const orderedProfiles = (partition: string): ReturnType<typeof vault.profiles> => vault.profiles(partition);
  /** One-based browser_profiles position or undefined if absent or beyond the limit. */
  function profileNumber(partition: string, profileId: string): number | undefined {
    const at = orderedProfiles(partition).findIndex(profile => profile.id === profileId) + 1;
    return at >= 1 && at <= BROWSER_FILL_LIMITS.profiles ? at : undefined;
  }

  /** browser_profiles exposes only Profile N position, opaque ID, field kinds and last use for this tab's storage. Omit labels and values. */
  async function profilesForAgent(call: BrowserCall, tab: T, ctx: C): Promise<BrowserResult> {
    if (guest) return result(call, 'done', engineText(RT.profilesNone, ctx.language), { tabId: tab.info.id });
    await vault.load(tab.partition);
    ctx.check();
    const list = orderedProfiles(tab.partition);
    if (!list.length) return result(call, 'done', engineText(RT.profilesNone, ctx.language), { tabId: tab.info.id });
    const lines = list.map((profile, at) => engineText(RT.profilesLine, ctx.language)(at + 1, profile.id, profile.kinds.join(', '),
      profile.lastUsedAt === null ? engineText(RT.loginsNever, ctx.language) : new Date(profile.lastUsedAt).toISOString().slice(0, 10)));
    return result(call, 'done', engineText(RT.profilesList, ctx.language)(lines.join('\n')), { tabId: tab.info.id });
  }

  /**
   * browser_fill_profile fills only tiers 1 and 2. With multiple sections and no focus or section, return 'needs-section' with section numbers, types, field kinds and counts only.
   * Use action fill-profile|<partition>|<id>|<section number> and target <rev>|<origin>|<plan hash>. Show only origin, fixed field kinds, count and section type on cards. Omit target field names.
   */
  async function fillProfileForAgent(call: BrowserCall, tab: T, ctx: C, action: Extract<BrowserAction, { op: 'fill-profile' }>): Promise<BrowserResult> {
    const granted = action.grant;
    const refuse = (code: FillCode): BrowserResult => {
      if (granted !== undefined) riskTokens.drop(granted);
      return result(call, code === 'changed' ? 'stale' : 'refused', engineText(PROFILE_TEXT[code], ctx.language), { tabId: tab.info.id });
    };
    try {
      const built = await buildProfilePlan(tab, action.id);
      if (!built.ok) return refuse(built.code);
      ctx.check();
      const { plan } = built;
      // Show agents only tier 1 and 2 fields in nonempty sections. picks indexes the original section.
      const views = plan.sections.map((section, original) => ({
        original, kind: section.kind,
        picks: section.fields.map((field, at) => (field.tier <= 2 ? at : -1)).filter(at => at >= 0),
      })).filter(view => view.picks.length > 0);
      if (!views.length) return refuse('no-field');
      const focused = views.findIndex(view => view.original === plan.focus);
      let at = -1;
      if (action.section !== undefined) at = views[action.section - 1] ? action.section - 1 : -1;
      else if (focused >= 0) at = focused;
      else if (views.length === 1) at = 0;
      if (at < 0) {
        if (granted !== undefined) riskTokens.drop(granted);
        const lines = views.map((view, index) => engineText(RT.fillProfileSectionLine, ctx.language)(index + 1, engineText(RT.fillSectionKind[view.kind], ctx.language),
          fillKinds(plan, view.picks.map(pick => plan.sections[view.original]!.fields[pick]!)).join(', '), view.picks.length));
        return result(call, 'refused', engineText(RT.fillProfileNeedsSection, ctx.language)(lines.join('\n')), { tabId: tab.info.id });
      }
      const view = views[at]!;
      const fields = view.picks.map(pick => plan.sections[view.original]!.fields[pick]!);
      const hash = planHash(plan, view.kind, fields);
      const kinds = fillKinds(plan, fields);
      const expected: RiskTokenRecord = { attempt: attemptKeyOf(call), tabId: tab.info.id, doc: tab.doc, frame: `${plan.topFrameId}|${plan.topLoaderId}|${plan.frameId}|${plan.loaderId}`, shareGen: tab.shareGen, humanGen: tab.humanGen,
        action: `fill-profile|${tab.partition}|${plan.profile.id}|${at + 1}`, target: `${plan.profile.rev}|${plan.origin}|${hash}`, risks: 'credential' };
      const open = granted === undefined && grantsCover(plan.origin, ['credential'], call.actionGrants, call.riskModes);
      if (granted === undefined && !open) {
        const number = profileNumber(tab.partition, plan.profile.id);
        const risk: BrowserRisk = { risks: ['credential'], op: 'fill-profile', token: riskTokens.issue(expected), origin: plan.origin, url: plan.origin,
          fill: { part: 'profile', kinds, count: fields.length, section: view.kind, ...(number !== undefined ? { index: number } : {}) } };
        return result(call, 'needs-approval', engineText(RT.riskNeedsApproval, ctx.language)('credential'), { tabId: tab.info.id, risk });
      }
      // Reject if the plan rebuilt after grant has a different hash from the one bound to the token.
      const matched = open || (granted !== undefined && riskTokens.take(granted, expected));
      if (tab.info.takeover || tab.userTurn || tab.human || !matched) return refuse('changed');
      const done = await runProfileFill(tab, 'agent', plan, view.original, view.picks, { shareGen: tab.shareGen, humanGen: tab.humanGen, doc: tab.doc }, ctx);
      if (!done.ok) return refuse(done.code);
      return result(call, 'done', engineText(RT.fillProfileDone, ctx.language)(done.count, kinds.join(', ')), { tabId: tab.info.id });
    } finally { releaseFill(tab); }
  }

  return {
    fillLogin, fillCode, loginsForAgent, fillLoginForAgent, profilesForAgent, fillProfileForAgent, profileFillPreview, profileFill, dropPlans, dispose,
    async topOrigin(tab) {
      if (guest || tab.closed || tab.suspended) return '';
      return (await topFrameOf(tab))?.origin ?? '';
    },
    failedText: code => FILL_FAILED[code](uiLanguage()),
  };
}
