/**
 * Chrome extension browser_logins and browser_fill_login use the vault in the conversation's default Lair browser partition.
 * Apply Lair credential approvals, skipping cards when covered by settings. Send passwords only through extension text input (page.type, Input.insertText). Exclude from results and expressions.
 * Chrome tabs do not yet support two-factor codes (part code).
 */
import { engineText } from '../../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../../shared/engine-text-browser-results';
import type { BrowserCall, BrowserResult, BrowserRisk } from '../../../shared/preview-agent';
import { grantsCover, type RiskTokens } from '../action-risk';
import { loginLines } from '../autofill';
import { LOGIN_USER_TYPES, PICK_LOGIN_USER } from '../login-fields';
import { originOf } from '../nav-guard';
import { isPlainHttpOrigin, maskUsername, type Vault } from '../vault';

/** Desktop vault access. vault is null until a browser window creates shared storage. */
export interface ChromeVaultAccess { vault(): Vault | null; partitionOf(projectKey: string): string }
let access: ChromeVaultAccess | null = null;
export function setChromeVaultAccess(next: ChromeVaultAccess | null): void { access = next; }

type Ask = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/** Fixed expression locating the username via login-fields.ts in the visible password field's form. Return only screen boxes without reading values. Multiple password forms yield ambiguous. */
const FIELDS_EXPRESSION = `(() => {
  const seen = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !e.disabled && !e.readOnly; };
  const inputs = [...document.querySelectorAll('input')].filter(seen);
  const passwords = inputs.filter(e => e.type === 'password');
  const pass = passwords[0] || null;
  const user = ${PICK_LOGIN_USER}(inputs, pass, seen);
  const rect = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
  return { doc: performance.timeOrigin, url: location.href, user: rect(user), pass: rect(pass), ambiguous: new Set(passwords.map(e => e.form)).size > 1 };
})()`;

interface Box { x: number; y: number; w: number; h: number }
interface Fields { doc?: number; url?: string; user?: Box | null; pass?: Box | null; ambiguous?: boolean }
interface ReadFields { elements?: Array<{ ref: string; role: string; box?: Box; type?: string; autocomplete?: string }>; documentId?: string }

/** Pass only observed input types to extension pre-action verification (expectField, hello capability 'field'). */
export function expectFieldOf(element: { type?: string; autocomplete?: string } | undefined): { expectField?: { type?: string; autocomplete?: string } } {
  if (!element || (element.type === undefined && element.autocomplete === undefined)) return {};
  return { expectField: { ...(element.type !== undefined ? { type: element.type } : {}), ...(element.autocomplete !== undefined ? { autocomplete: element.autocomplete } : {}) } };
}

function sameBox(a: Box | null | undefined, b: Box | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** Choose the nearest read element ref with its box inside the field and at least half its width. Return null for no match or ties. */
function refAt(elements: ReadFields['elements'], field: Box): string | null {
  const slack = 2;
  const near = (elements ?? []).flatMap(element => {
    const box = element.box;
    if (!box || element.role === 'button' || element.role === 'link') return [];
    const inside = box.x >= field.x - slack && box.y >= field.y - slack
      && box.x + box.w <= field.x + field.w + slack && box.y + box.h <= field.y + field.h + slack;
    if (!inside || box.w < field.w / 2) return [];
    const gap = Math.abs(box.x - field.x) + Math.abs(box.y - field.y) + Math.abs(box.w - field.w) + Math.abs(box.h - field.h);
    return [{ ref: element.ref, gap }];
  }).sort((a, b) => a.gap - b.gap);
  const [first, second] = near;
  return first && first.gap !== second?.gap ? first.ref : null;
}

/** browser_logins lists saved top-origin logins in Lair tab format without secrets. */
export async function chromeLogins(call: BrowserCall, id: string, url: string): Promise<BrowserResult> {
  const base = { kind: 'browser-result' as const, callId: call.callId, tabId: id };
  const lang = call.language;
  const vault = access?.vault();
  if (!access || !vault) return { ...base, outcome: 'refused', text: engineText(RT.noBrowserWindow, lang) };
  const origin = originOf(url);
  const partition = access.partitionOf(call.projectKey);
  await vault.load(partition);
  const found = origin ? vault.matches(partition, origin) : [];
  if (!found.length) return { ...base, outcome: 'done', text: engineText(RT.loginsNone, lang)(origin || url) };
  return { ...base, outcome: 'done', text: engineText(RT.loginsList, lang)(origin, loginLines(found, lang)) };
}

/** browser_fill_login binds approval to attempt, tab, document, URL, scope, entry, rev and field presence. */
/** fields indicates whether read elements carry type (hello capability 'fields'). Verify the selected password field before entry.
 * field enables expectField immediately before execution. The extension rejects intervening changes with field_changed. */
export async function chromeFillLogin(call: BrowserCall, id: string, url: string, ask: Ask, tokens: RiskTokens, fields: boolean, field: boolean): Promise<BrowserResult> {
  const action = call.action;
  const base = { kind: 'browser-result' as const, callId: call.callId, tabId: id };
  const lang = call.language;
  if (action.op !== 'fill-login') return { ...base, outcome: 'refused', text: engineText(RT.chromeUnsupported, lang)(action.op) };
  const granted = action.grant;
  const refuse = (text: { readonly ko: string; readonly en: string }, outcome: 'refused' | 'stale' = 'refused'): BrowserResult => {
    if (granted !== undefined) tokens.drop(granted);
    return { ...base, outcome, text: engineText(text, lang) };
  };
  if (action.part === 'code') return { ...base, outcome: 'refused', text: engineText(RT.chromeUnsupported, lang)('part code') };
  const vault = access?.vault();
  if (!access || !vault) return refuse(RT.noBrowserWindow);
  const partition = access.partitionOf(call.projectKey);
  await vault.load(partition);
  const item = vault.find(partition, action.id);
  const origin = originOf(url);
  if (!item) return refuse(RT.fillLoginNotFound);
  if (item.origin !== origin) return refuse(RT.fillLoginOrigin);
  const probe = (await ask('page.evaluate', { expression: FIELDS_EXPRESSION }) as { value?: Fields }).value;
  if (typeof probe?.doc !== 'number' || probe.url !== url) return refuse(RT.fillLoginChanged, 'stale');
  if (probe.ambiguous) return refuse(RT.fillLoginAmbiguous);
  const useUser = !!probe.user && !!item.username;
  if (!probe.pass && !useUser) return refuse(RT.fillLoginNoField);
  // Older extensions lacking field types cannot detect temporary swaps during reads. Skip password entry.
  if (probe.pass && !fields) return { ...base, outcome: 'refused', text: engineText(RT.chromeNeedsExtension, lang)('browser_fill_login') };
  const expected = { attempt: JSON.stringify([call.generation, call.sessionId, call.turnId, call.attemptId]), tabId: id, doc: probe.doc, frame: url, shareGen: 0, humanGen: 0,
    action: `fill-login|${partition}|${item.id}`, target: `${item.rev}|${item.origin}|${probe.pass ? 'p' : '-'}|${useUser ? 'u' : '-'}`, risks: 'credential' };
  if (granted === undefined && !grantsCover(item.origin, ['credential'], call.actionGrants, call.riskModes)) {
    const risk: BrowserRisk = { risks: ['credential'], op: 'fill-login', token: tokens.issue(expected), origin: item.origin, url: item.origin,
      target: { role: 'login', name: maskUsername(item.username) }, ...(isPlainHttpOrigin(item.origin) ? { insecure: true } : {}) };
    return { ...base, outcome: 'needs-approval', risk, text: engineText(RT.riskNeedsApproval, lang)('credential') };
  }
  if (granted !== undefined && !tokens.take(granted, expected)) return refuse(RT.fillLoginChanged, 'stale');
  // Target by ref. Measure boxes immediately before and after reading. Match refs only if doc and both boxes remain unchanged.
  // Stop on layout changes such as username and password swaps that could direct box matching to the wrong field.
  const before = (await ask('page.evaluate', { expression: FIELDS_EXPRESSION }) as { value?: Fields }).value;
  const read = await ask('page.read', { maxChars: 1 }) as ReadFields;
  const now = (await ask('page.evaluate', { expression: FIELDS_EXPRESSION }) as { value?: Fields }).value;
  if (now?.doc !== probe.doc || before?.doc !== probe.doc || now.ambiguous) return refuse(RT.fillLoginChanged, 'stale');
  if (!sameBox(before.user, now.user) || !sameBox(before.pass, now.pass)) return refuse(RT.fillLoginChanged, 'stale');
  const userRef = useUser && now.user ? refAt(read.elements, now.user) : null;
  const passRef = probe.pass && now.pass ? refAt(read.elements, now.pass) : null;
  if ((useUser && !userRef) || (probe.pass && !passRef) || (userRef && userRef === passRef)) return refuse(RT.fillLoginChanged, 'stale');
  // Check observed types. Enter passwords only in type=password and usernames only in text fields. Each ref targets that element directly.
  // Skip this check on older extensions lacking field types since only usernames reach here.
  const kindHolds = (page: ReadFields, ref: string, password: boolean): boolean => {
    if (!fields) return !password;
    const type = page.elements?.find(element => element.ref === ref)?.type;
    return password ? type === 'password' : LOGIN_USER_TYPES.includes(type ?? '');
  };
  if ((passRef && !kindHolds(read, passRef, true)) || (userRef && !kindHolds(read, userRef, false))) return refuse(RT.fillLoginChanged, 'stale');
  let secret: string | null = null;
  if (probe.pass) {
    const revealed = await vault.reveal(partition, item.id, item.rev);
    if (!revealed.ok) return refuse(revealed.reason === 'changed' || revealed.reason === 'not-found' ? RT.fillLoginChanged : revealed.reason === 'no-password' ? RT.fillLoginNoPassword
      : revealed.reason === 'no-keyring' ? RT.fillLoginNoKeyring : revealed.reason === 'decrypt-failed' ? RT.fillDecryptFailed : RT.fillLoginUnavailable);
    secret = revealed.secret;
  }
  // Reread before targeted entry and require unchanged document and type. The extension rejects later changes with document_changed or field_changed.
  const put = async (ref: string, text: string, password: boolean): Promise<boolean> => {
    const latest = await ask('page.read', { maxChars: 1 }) as ReadFields;
    if (latest.documentId !== read.documentId || !kindHolds(latest, ref, password)) return false;
    const checked = field ? expectFieldOf(latest.elements?.find(element => element.ref === ref)) : {};
    await ask('page.type', { ref, text, clear: true, ...(read.documentId ? { expectDocumentId: read.documentId } : {}), ...checked });
    return true;
  };
  if (userRef && !await put(userRef, item.username, false)) return refuse(RT.fillLoginChanged, 'stale');
  // Report acted if the username was already entered.
  if (secret !== null && passRef && !await put(passRef, secret, true)) return userRef ? { ...refuse(RT.fillLoginUserOnly, 'stale'), acted: true } : refuse(RT.fillLoginChanged, 'stale');
  void vault.touch(partition, item.id);
  return { ...base, outcome: 'done', text: engineText(RT.fillLoginDone, lang)(maskUsername(item.username)) };
}
