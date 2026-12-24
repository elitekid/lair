// Preview browser agent tool definitions, input validation and capture evidence files.
// service.ts handles approvals, modes, limits and transport. Handle only shapes and files here.
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BROWSER_READ_MODES, BROWSER_STEP_LABEL_KEYS, BROWSER_STEP_REASON_LABEL_KEY, type BrowserAction, type BrowserFillField, type BrowserPoint } from '../shared/preview-agent';
import type { Turn, TurnBrowserStep } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import { wire, WireError, t as wireText } from '../shared/i18n/wire';
import type { UiLanguage } from '../shared/i18n/core';
import { t as browserText } from '../shared/i18n/browser';
import { ENGINE_TEXT, engineText, type EngineLanguage, type EngineTextEntry } from '../shared/engine-text';
import { BROWSER_TOOL_TEXT } from '../shared/engine-text-browser';
import type { AppTool } from './engine-contract';
import { BROWSER_FILL_LIMITS } from '../shared/browser-origins';
import { SITE_DATA_KINDS } from '../shared/browser-site-data';

export const BROWSER_EVIDENCE_FOLDER = 'browser-evidence';
/** Store agent page downloads under app data outside the workspace (<chat>/<request>/<name>). */
export const BROWSER_DOWNLOADS_FOLDER = 'browser-downloads';
/** Total download retention limit. Evict oldest inactive request folders first. */
export const BROWSER_DOWNLOADS_LIMIT = 1024 * 1024 * 1024;
/** Total browser evidence limit. Evict oldest request folders first. */
export const BROWSER_EVIDENCE_LIMIT = 200 * 1024 * 1024;
/** Maximum captures per request. */
export const BROWSER_CAPTURE_LIMIT = 20;
/** Action history limits for steps and images per request (including reused captures) and total image bytes in HTML. */
export const BROWSER_STEP_LIMIT = 200;
export const BROWSER_STEP_IMAGE_LIMIT = 60;
export const BROWSER_RECORD_IMAGE_BYTES = 30 * 1024 * 1024;
/** Backend browser response timeout. Leave the result unconfirmed without retrying. */
export const BROWSER_WAIT_MS = 30_000;

const ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
/** Accept only path-safe characters in capture UUIDs because the UI supplies them. */
export const CAPTURE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** since 2 excludes tools from Codex chats initialized before version 2. The 'run' operation executes a batch via browser_run in src/backend/browser-run.ts. */
export interface BrowserToolSpec {
  name: Extract<AppTool['name'], `browser_${string}`>;
  description: string;
  inputSchema: Record<string, unknown>;
  op: BrowserAction['op'] | 'run';
  since?: 2;
  deferLoading?: AppTool['deferLoading'];
}

/** Maximum steps per browser_run, shared by the schema and executor. */
export const BROWSER_RUN_STEP_LIMIT = 12;

// Include list and open up front for their usage instructions (FLOW). Discover other tools on demand.
const ALWAYS_LOADED = new Set(['browser_list', 'browser_open']);

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const schema = (required: string[], properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, required, properties });
const num = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'number', description, ...extra });

/** Build tools at call time in the chat's instruction language. Names, argument names, schema shapes, since and ordering are language-independent. */
export function browserTools(language: EngineLanguage): BrowserToolSpec[] {
  const T = BROWSER_TOOL_TEXT;
  const t = <V>(entry: EngineTextEntry<V>): V => engineText(entry, language);
  const FLOW = t(T.flow);
  const ORIGINS = t(T.origins);
  const HUMAN = t(T.human);
  const COORD_HELP = t(T.coordHelp);
  const POINT = (label: string) => ({ type: 'object', additionalProperties: false, description: t(T.pointHelp)(label), properties: {
    ref: str(t(T.refRead)), selector: str(t(T.selectorOne)),
    x: num(COORD_HELP, { minimum: 0, maximum: 20000 }), y: num(COORD_HELP, { minimum: 0, maximum: 20000 }) } });
  const TAB = str(t(T.tabId));
  const specs: BrowserToolSpec[] = [
  { name: 'browser_list', op: 'list', inputSchema: schema([], { candidates: { type: 'boolean', description: t(T.listCandidates) } }),
    description: `${t(T.listDesc)} ${FLOW} ${t(T.accessGuide)}` },
  { name: 'browser_open', op: 'open', inputSchema: schema(['url'], { url: str(t(T.openUrl)), keep: { type: 'boolean', description: t(T.openKeep) },
    target: { type: 'string', enum: ['lair', 'chrome'], description: t(T.openTarget) }, browserId: { type: 'string', minLength: 1 } }),
    description: `${t(T.openDesc)} ${ORIGINS}` },
  { name: 'browser_navigate', op: 'navigate', inputSchema: schema(['tabId'], {
    tabId: TAB, url: str(t(T.navigateUrl)), action: str(t(T.navigateAction), { enum: ['back', 'forward', 'reload', 'reload-hard'] }) }),
    description: `${t(T.navigateDesc)} ${ORIGINS}` },
  { name: 'browser_read', op: 'read', inputSchema: schema(['tabId'], {
    tabId: TAB, mode: str(t(T.readMode), { enum: [...BROWSER_READ_MODES] }),
    offset: { type: 'integer', minimum: 0, description: t(T.readOffset) }, whole: { type: 'boolean', description: t(T.readWhole) },
    ref: str(t(T.readRef)), selector: str(t(T.readSelector)) }),
    description: `${t(T.readDesc)} ${t(T.readModes)}` },
  { name: 'browser_click', op: 'click', inputSchema: schema(['tabId'], {
    tabId: TAB, ref: str(t(T.refRead)), selector: str(t(T.selectorNoRef)),
    x: num(COORD_HELP, { minimum: 0, maximum: 20000 }), y: num(COORD_HELP, { minimum: 0, maximum: 20000 }),
    button: str(t(T.clickButton), { enum: ['left', 'right'] }), double: { type: 'boolean', description: t(T.clickDouble) } }),
    description: `${t(T.clickDesc)} ${HUMAN}` },
  { name: 'browser_type', op: 'type', inputSchema: schema(['tabId'], {
    tabId: TAB, ref: str(t(T.typeRef)), text: str(t(T.typeText)), html: str(t(T.typeHtml)), submit: { type: 'boolean', description: t(T.typeSubmit) },
    paste: { type: 'boolean', description: t(T.typePaste) } }),
    description: `${t(T.typeDesc)} ${HUMAN}` },
  { name: 'browser_press', op: 'press', inputSchema: schema(['tabId', 'key'], { tabId: TAB, key: str(t(T.pressKey)) }),
    description: `${t(T.pressDesc)} ${HUMAN}` },
  { name: 'browser_dialog', op: 'dialog', inputSchema: schema(['tabId', 'accept'], {
    tabId: TAB, accept: { type: 'boolean', description: t(T.dialogAccept) }, text: str(t(T.dialogText)) }),
    description: `${t(T.dialogDesc)} ${HUMAN}` },
  { name: 'browser_screenshot', op: 'screenshot', inputSchema: schema(['tabId'], { tabId: TAB, boardId: str(t(T.screenshotBoardId)) }),
    description: t(T.screenshotDesc) },
  { name: 'browser_console', op: 'console', inputSchema: schema(['tabId'], { tabId: TAB, devtools: { type: 'boolean', description: t(ENGINE_TEXT.browserDevtools) } }),
    description: t(T.consoleDesc) },
  { name: 'browser_hover', op: 'hover', inputSchema: schema(['tabId'], {
    tabId: TAB, ref: str(t(T.refRead)), selector: str(t(T.selectorNoRef)) }),
    description: t(T.hoverDesc) },
  { name: 'browser_scroll', op: 'scroll', inputSchema: schema(['tabId'], {
    tabId: TAB, ref: str(t(T.scrollRef)), direction: str(t(T.scrollDirection), { enum: ['up', 'down', 'left', 'right'] }),
    pages: num(t(T.scrollPages), { minimum: 0.1, maximum: 10 }) }),
    description: t(T.scrollDesc) },
  { name: 'browser_fill', op: 'fill', inputSchema: schema(['tabId', 'fields'], {
    tabId: TAB, fields: { type: 'array', minItems: 1, maxItems: 20, description: t(T.fillFields), items: schema(['ref'], {
      ref: str(t(T.refRead)), value: str(t(T.fillValue)),
      values: { type: 'array', items: { type: 'string' }, description: t(T.fillValues) } }) } }),
    description: `${t(T.fillDesc)} ${HUMAN}` },
  { name: 'browser_upload', op: 'upload', inputSchema: schema(['tabId', 'ref', 'paths'], {
    tabId: TAB, ref: str(t(T.uploadRef)),
    paths: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string' }, description: t(T.uploadPaths) } }),
    description: t(T.uploadDesc) },
  { name: 'browser_network', op: 'network', inputSchema: schema(['tabId'], {
    tabId: TAB, requestId: str(t(T.networkRequestId)), failedOnly: { type: 'boolean', description: t(T.networkFailedOnly) },
    contains: str(t(T.networkContains)), all: { type: 'boolean', description: t(T.networkAll) } }),
    description: t(T.networkDesc) },
  { name: 'browser_wait', op: 'wait', inputSchema: schema(['tabId'], {
    tabId: TAB, text: str(t(T.waitText)), selector: str(t(T.waitSelector)), ref: str(t(T.waitRef)), gone: { type: 'boolean', description: t(T.waitGone) },
    seconds: num(t(T.waitSeconds), { minimum: 1, maximum: 15 }) }),
    description: t(T.waitDesc) },
  { name: 'browser_close', op: 'close', inputSchema: schema(['tabId'], { tabId: TAB }),
    description: t(T.closeDesc) },
  { name: 'browser_resize', op: 'resize', inputSchema: schema(['tabId', 'width'], {
    tabId: TAB, width: str(t(T.resizeWidth), { enum: ['full', 'desktop', 'tablet', 'phone'] }) }),
    description: t(T.resizeDesc) },
  { name: 'browser_handoff', op: 'handoff-start', inputSchema: schema(['tabId', 'reason'], {
    tabId: TAB, reason: str(t(T.handoffReason)) }),
    description: t(T.handoffDesc) },
  { name: 'browser_evaluate', op: 'evaluate', since: 2, inputSchema: schema(['tabId', 'expression'], {
    tabId: TAB, expression: str(t(T.evaluateExpression), { minLength: 1, maxLength: 10000 }) }),
    description: t(T.evaluateDesc) },
  { name: 'browser_drag', op: 'drag', since: 2, inputSchema: schema(['tabId', 'from', 'to'], { tabId: TAB, from: POINT(t(T.dragFrom)), to: POINT(t(T.dragTo)) }),
    description: `${t(T.dragDesc)} ${HUMAN}` },
  { name: 'browser_downloads', op: 'downloads', since: 2, inputSchema: schema([], {
    wait: num(t(T.downloadsWait), { minimum: 0, maximum: 15 }),
    cancel: { type: 'boolean', description: t(T.downloadsCancel) }, tabId: str(t(T.downloadsTabId)) }),
    description: t(T.downloadsDesc) },
  { name: 'browser_logins', op: 'logins', since: 2, inputSchema: schema(['tabId'], { tabId: TAB }),
    description: t(T.loginsDesc) },
  { name: 'browser_fill_login', op: 'fill-login', since: 2, inputSchema: schema(['tabId', 'id'], { tabId: TAB, id: str(t(T.fillLoginId)),
    part: str(t(T.fillLoginPart), { enum: ['login', 'code'] }) }),
    description: t(T.fillLoginDesc) },
  { name: 'browser_profiles', op: 'profiles', since: 2, inputSchema: schema(['tabId'], { tabId: TAB }),
    description: t(T.profilesDesc) },
  { name: 'browser_cookies', op: 'cookies', since: 2, inputSchema: schema(['tabId'], { tabId: TAB }),
    description: t(T.cookiesDesc) },
  { name: 'browser_clear_site_data', op: 'clear-site-data', since: 2, inputSchema: schema(['tabId'], {
    tabId: TAB, kinds: { type: 'array', items: { type: 'string', enum: [...SITE_DATA_KINDS] } } }),
    description: t(T.clearSiteDataDesc) },
  { name: 'browser_fill_profile', op: 'fill-profile', since: 2, inputSchema: schema(['tabId', 'id'], { tabId: TAB, id: str(t(T.fillProfileId)),
    section: { type: 'integer', description: t(T.fillProfileSection), minimum: 1, maximum: BROWSER_FILL_LIMITS.fields } }),
    description: t(T.fillProfileDesc) },
  // Batch args vary by tool. Accept arbitrary objects here and let the executor validate with parseBrowserArgs.
  { name: 'browser_run', op: 'run', since: 2, inputSchema: schema(['steps'], {
    steps: { type: 'array', minItems: 1, maxItems: BROWSER_RUN_STEP_LIMIT, description: t(T.runSteps), items: schema(['tool'], {
      tool: str(t(T.runTool)), args: { type: 'object', description: t(T.runArgs), additionalProperties: true } }) },
    tabId: str(t(T.runTabId)) }),
    description: t(T.runDesc) },
  ];
  return specs.map(spec => ALWAYS_LOADED.has(spec.name) ? spec : { ...spec, deferLoading: true });
}

const SECRET_NAME = /token|secret|key|session|auth|password|code|sig/i;

// Both checks start only at the head of a run, so a long value without a match stays linear.
const SECRET_PAIR = /(?<![\w.-])(?=[\w.-]*?(?:token|secret|key|session|auth|password|code|sig))[\w.-]+\s*[=:]/i;
const CREDENTIALS = /(?<![^\s/])[^\s/][^\s/:]*:[^\s/]*@/;
const URL_DEPTH = 3;

/** Redact sensitive query values, embedded URLs, fragments and credentials from progress URLs. Keep only the length for unparseable URLs. */
function urlForDisplay(value: string, depth = 0, language: DisplayLanguage = 'ko'): string {
  if (depth > URL_DEPTH) return '***';
  try {
    const url = new URL(value);
    if (url.username || url.password) { url.username = '***'; url.password = ''; }
    if (url.search) {
      const pairs: Array<[string, string]> = [];
      for (const [name, raw] of url.searchParams) {
        let next = raw;
        if (SECRET_NAME.test(name)) next = '***';
        // Apply the same redaction to nested scheme-relative URLs (//host) and other schemes.
        else if (/^\/\//.test(raw)) next = urlForDisplay(`https:${raw}`, depth + 1, language).replace(/^https:/, '');
        else if (/^[a-z][\w+.-]*:\/\//i.test(raw)) next = urlForDisplay(raw, depth + 1, language);
        else if (SECRET_PAIR.test(raw) || CREDENTIALS.test(raw)) next = '***';
        pairs.push([name, next]);
      }
      url.search = new URLSearchParams(pairs).toString();
    }
    if (url.hash) url.hash = '#***';
    return url.toString();
  } catch { return language === 'en' ? `address, ${chars(value.length)}` : `주소 ${value.length}자`; }
}

/** English summary character count (1 char or N chars). */
function chars(count: number): string { return `${count} ${count === 1 ? 'char' : 'chars'}`; }

/** Redact HTTP(S) URLs in progress text via urlForDisplay. Leave model results intact. */
export function browserResultForDisplay(text: string, tool?: string, language: DisplayLanguage = 'ko'): string {
  // Script results contain page data. Record only their length.
  if (tool && /(?:^|__|\.)browser_evaluate$/.test(tool)) return language === 'en' ? `result, ${chars(text.length)}` : `결과 ${text.length}자`;
  return text.replace(/https?:\/\/[^\s<>"'`]+/gi, found => {
    const tail = /[.,;:!?)\]}]+$/.exec(found)?.[0] ?? '';
    return urlForDisplay(tail ? found.slice(0, -tail.length) : found, 0, language) + tail;
  });
}

/** Store Korean progress summaries in detail and include English via detailI18n. */
export type DisplayLanguage = 'ko' | 'en';
const OMITTED_TEXT = { ko: '값 생략', en: 'value omitted' } as const;

/** Supply activity detailI18n only when Korean and English summaries differ. Otherwise retain legacy detail alone. */
export function browserDetailI18n(ko: string | undefined, en: string | undefined): WireText | undefined {
  return ko && en && ko !== en ? wire('wireWork.browserDetail', { ko, en } as { ko: string }) : undefined;
}

/** Strip a recognized MCP prefix (mcp__lair_app__, lair_app__ or lair_app.) and leave bare names intact. */
export function browserToolShortName(name: string): string {
  return name.replace(/^(mcp__lair_app__|lair_app__|lair_app\.)/, '');
}

/**
 * Allow only schema fields in browser tool progress inputs. Show lengths for entered text and values and redact sensitive URL values.
 * Leave actual model arguments unchanged. Return undefined for unregistered browser tools.
 */
export function browserInputForDisplay(name: string, input: Record<string, unknown>, language: DisplayLanguage = 'ko', specs: readonly BrowserToolSpec[] = browserTools('ko')): Record<string, unknown> | undefined {
  const OMITTED = OMITTED_TEXT[language];
  const short = browserToolShortName(name);
  // Tool and field names are identical in every language.
  // Batch steps reuse the outer tool list to avoid rebuilding it per step.
  const spec = specs.find(tool => tool.name === short);
  if (!spec) return undefined;
  const allowed = new Set(Object.keys((spec.inputSchema.properties ?? {}) as Record<string, unknown>));
  const length = (value: unknown) => typeof value === 'string' ? (language === 'en' ? `text, ${chars(value.length)}` : `글 ${value.length}자`) : OMITTED;
  const plain = (value: unknown) => {
    if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '')}…` : value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    return OMITTED;
  };
  const values = (value: unknown) => Array.isArray(value) ? (language === 'en' ? `${value.length} ${value.length === 1 ? 'item' : 'items'}` : `${value.length}개`) : OMITTED;
  const out: Record<string, unknown> = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) { dropped++; continue; }
    if (spec.op === 'evaluate' && key === 'expression') out[key] = typeof value === 'string' ? (language === 'en' ? `script, ${chars(value.length)}` : `스크립트 ${value.length}자`) : OMITTED;
    else if (spec.op === 'drag' && (key === 'from' || key === 'to')) {
      const item = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
      const entry: Record<string, unknown> = {};
      if ('ref' in item) entry.ref = typeof item.ref === 'string' && item.ref.length <= 200 ? item.ref : OMITTED;
      if ('selector' in item) entry.selector = typeof item.selector === 'string' && item.selector.length <= 300 ? item.selector : OMITTED;
      if (typeof item.x === 'number' && typeof item.y === 'number') { entry.x = item.x; entry.y = item.y; }
      out[key] = entry;
    } else if ((spec.op === 'type' || spec.op === 'dialog') && (key === 'text' || key === 'html')) out[key] = length(value);
    else if (spec.op === 'fill' && key === 'value') out[key] = length(value);
    else if (spec.op === 'fill' && key === 'values') out[key] = values(value);
    else if (spec.op === 'fill' && key === 'fields') {
      out[key] = Array.isArray(value) ? value.map(field => {
        const item = field !== null && typeof field === 'object' && !Array.isArray(field) ? field as Record<string, unknown> : {};
        const entry: Record<string, unknown> = {};
        if ('ref' in item) entry.ref = typeof item.ref === 'string' && item.ref.length <= 200 ? item.ref : OMITTED;
        if ('value' in item) entry.value = length(item.value);
        if ('values' in item) entry.values = values(item.values);
        return entry;
      }) : OMITTED;
    } else if (key === 'url' && (spec.op === 'open' || spec.op === 'navigate')) out[key] = typeof value === 'string' ? urlForDisplay(value, 0, language) : OMITTED;
    // Apply each tool's display rules to batch steps, including length-only text inputs.
    else if (spec.op === 'run' && key === 'steps') {
      out[key] = Array.isArray(value) ? value.slice(0, 20).map(raw => {
        const step = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
        const tool = typeof step.tool === 'string' && step.tool.length <= 100 ? step.tool : OMITTED;
        const args = step.args !== null && typeof step.args === 'object' && !Array.isArray(step.args) && tool !== 'browser_run' ? browserInputForDisplay(tool, step.args as Record<string, unknown>, language, specs) : undefined;
        return { tool, ...(args ? { args } : {}) };
      }) : OMITTED;
    } else out[key] = plain(value);
  }
  if (dropped) { if (language === 'en') out['other fields'] = `${dropped} ${dropped === 1 ? 'item' : 'items'}`; else out['다른 칸'] = `${dropped}개`; }
  return out;
}

function text(args: Record<string, unknown>, key: string, max: number, required: boolean, language: EngineLanguage): string | undefined | Error {
  const E = BROWSER_TOOL_TEXT;
  const value = args[key];
  if (value === undefined || value === null || value === '') return required ? new Error(engineText(E.errNeeded, language)(key)) : undefined;
  if (typeof value !== 'string') return new Error(engineText(E.errNotString, language)(key));
  if (value.length > max) return new Error(engineText(E.errTooLong, language)(key, max));
  return value;
}

/** Require both x and y as finite numbers from 0 to 20000 or neither. Return undefined if absent. */
function pointOf(args: Record<string, unknown>, language: EngineLanguage): { x: number; y: number } | undefined | Error {
  const { x, y } = args;
  if (x === undefined && y === undefined) return undefined;
  if (x === undefined || y === undefined) return new Error(engineText(BROWSER_TOOL_TEXT.errXyTogether, language));
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 20_000 || y < 0 || y > 20_000) return new Error(engineText(BROWSER_TOOL_TEXT.errXyRange, language));
  return { x, y };
}

/** Validate model arguments and build an action or return a reason for rejection to the model. */
/** Central length limits for browser_type text and html. */
const TYPE_TEXT_MAX = 20_000;

export function parseBrowserArgs(op: BrowserAction['op'], args: Record<string, unknown>, language: EngineLanguage): { action: BrowserAction } | { error: string } {
  const E = BROWSER_TOOL_TEXT;
  const say = <V>(entry: EngineTextEntry<V>): V => engineText(entry, language);
  const get = (key: string, max: number, required = false) => text(args, key, max, required, language);
  const first = <T extends Array<string | undefined | Error>>(...values: T): Error | undefined => values.find((value): value is Error => value instanceof Error);
  if (op === 'list') {
    if (args.candidates !== undefined && typeof args.candidates !== 'boolean') return { error: say(E.errBoolean)('candidates') };
    return { action: { op, ...(args.candidates === true ? { candidates: true } : {}) } };
  }
  if (op === 'open') {
    const url = get('url', 4096, true);
    if (url instanceof Error) return { error: url.message };
    if (args.keep !== undefined && typeof args.keep !== 'boolean') return { error: say(E.errBoolean)('keep') };
    if (args.target !== undefined && args.target !== 'lair' && args.target !== 'chrome') return { error: say(E.errTarget) };
    // Require supplied fields to be nonempty strings. Empty strings are distinct from omissions.
    const browserId = get('browserId', 200, args.browserId !== undefined);
    if (browserId instanceof Error) return { error: browserId.message };
    if (browserId !== undefined && args.target === 'lair') return { error: say(E.errBrowserIdTarget) };
    // browserId identifies a connected browser and implies chrome even without target.
    const chrome = args.target === 'chrome' || browserId !== undefined;
    return { action: { op, url: url!, ...(args.keep === true ? { keep: true } : {}), ...(chrome ? { target: 'chrome' as const } : {}), ...(browserId !== undefined ? { browserId } : {}) } };
  }
  if (op === 'downloads') {
    const wait = args.wait;
    if (wait !== undefined && (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || wait > 15)) return { error: say(E.errWaitRange) };
    if (args.cancel !== undefined && typeof args.cancel !== 'boolean') return { error: say(E.errBoolean)('cancel') };
    if (args.cancel === true) {
      // Cancellation targets one tab. Use a distinct operation outside the read-only list.
      const cancelTab = get('tabId', 200, true);
      if (cancelTab instanceof Error) return { error: cancelTab.message };
      return { action: { op: 'download-cancel', tabId: cancelTab! } };
    }
    return { action: { op, ...(wait !== undefined ? { wait } : {}) } };
  }
  const tabId = get('tabId', 200, true);
  if (tabId instanceof Error) return { error: tabId.message };
  const id = tabId!;
  if (op === 'screenshot') {
    // With boardId, use a separate operation outside the read-only list to add the image as a board card.
    const boardId = get('boardId', 200);
    if (boardId instanceof Error) return { error: boardId.message };
    return { action: boardId !== undefined ? { op: 'board-shot', tabId: id, boardId } : { op, tabId: id } };
  }
  if (op === 'console') {
    if (args.devtools !== undefined && typeof args.devtools !== 'boolean') return { error: say(E.errBoolean)('devtools') };
    // devtools opens a visible window, so give it a distinct operation outside the read-only list.
    return { action: args.devtools === true ? { op: 'devtools', tabId: id } : { op, tabId: id } };
  }
  if (op === 'read') {
    const mode = args.mode;
    if (mode !== undefined && mode !== null && !(BROWSER_READ_MODES as readonly unknown[]).includes(mode)) return { error: say(E.errReadMode) };
    const markdown = mode === 'markdown';
    const tree = mode === undefined || mode === null || mode === 'tree';
    const offset = args.offset;
    if (offset !== undefined && offset !== null) {
      if (!markdown && !tree) return { error: say(E.errOffsetNotDiff) };
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return { error: say(E.errOffsetRange) };
    }
    // Only tree reads can target a single ref or selector.
    const ref = get('ref', 200);
    const selector = get('selector', 2000);
    const scopeBad = first(ref, selector);
    if (scopeBad) return { error: scopeBad.message };
    if (ref !== undefined && selector !== undefined) return { error: say(E.errRefOrSelector) };
    if (!tree && (ref !== undefined || selector !== undefined)) return { error: say(E.errReadTreeOnly)(ref !== undefined ? 'ref' : 'selector') };
    if (args.whole !== undefined && args.whole !== null) {
      if (typeof args.whole !== 'boolean') return { error: say(E.errBoolean)('whole') };
      if (!markdown && args.whole) return { error: say(E.errReadMarkdownOnly)('whole') };
    }
    return { action: { op, tabId: id, ...(mode === 'diff' || markdown ? { mode: mode as 'diff' | 'markdown' } : {}),
      ...((markdown || tree) && typeof offset === 'number' && offset > 0 ? { offset } : {}), ...(markdown && args.whole === true ? { whole: true } : {}),
      ...(ref !== undefined ? { ref: ref as string } : selector !== undefined ? { selector: selector as string } : {}) } };
  }
  if (op === 'navigate') {
    const url = get('url', 4096);
    const action = get('action', 20);
    const bad = first(url, action);
    if (bad) return { error: bad.message };
    if ((url === undefined) === (action === undefined)) return { error: say(E.errUrlOrAction) };
    if (action !== undefined && action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'reload-hard') return { error: say(E.errActionEnum) };
    return { action: { op, tabId: id, ...(url !== undefined ? { url: url as string } : { action: action as 'back' | 'forward' | 'reload' | 'reload-hard' }) } };
  }
  if (op === 'click') {
    const ref = get('ref', 200);
    const selector = get('selector', 2000);
    const bad = first(ref, selector);
    if (bad) return { error: bad.message };
    const point = pointOf(args, language);
    if (point instanceof Error) return { error: point.message };
    if ([ref, selector, point].filter(item => item !== undefined).length !== 1) return { error: say(E.errOneOfRefSelectorXy) };
    if (args.button !== undefined && args.button !== 'left' && args.button !== 'right') return { error: say(E.errButtonEnum) };
    if (args.double !== undefined && typeof args.double !== 'boolean') return { error: say(E.errBoolean)('double') };
    return { action: { op, tabId: id, ...(ref !== undefined ? { ref: ref as string } : selector !== undefined ? { selector: selector as string } : point!),
      ...(args.button === 'right' ? { button: 'right' as const } : {}), ...(args.double === true ? { double: true } : {}) } };
  }
  if (op === 'evaluate') {
    const expression = get('expression', 10_000, true);
    if (expression instanceof Error) return { error: expression.message };
    return { action: { op, tabId: id, expression: expression! } };
  }
  if (op === 'drag') {
    const ends: BrowserPoint[] = [];
    for (const key of ['from', 'to']) {
      const raw = args[key];
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { error: say(E.errDragObject)(key) };
      const entry = raw as Record<string, unknown>;
      const ref = text(entry, 'ref', 200, false, language);
      const selector = text(entry, 'selector', 2000, false, language);
      const bad = first(ref, selector);
      if (bad) return { error: `${key}.${bad.message}` };
      const point = pointOf(entry, language);
      if (point instanceof Error) return { error: `${key}: ${point.message}` };
      if ([ref, selector, point].filter(item => item !== undefined).length !== 1) return { error: say(E.errDragOne)(key) };
      ends.push(ref !== undefined ? { ref: ref as string } : selector !== undefined ? { selector: selector as string } : point!);
    }
    return { action: { op, tabId: id, from: ends[0], to: ends[1] } };
  }
  if (op === 'hover') {
    const ref = get('ref', 200);
    const selector = get('selector', 2000);
    const bad = first(ref, selector);
    if (bad) return { error: bad.message };
    if ((ref === undefined) === (selector === undefined)) return { error: say(E.errRefOrSelector) };
    return { action: { op, tabId: id, ...(ref !== undefined ? { ref: ref as string } : { selector: selector as string }) } };
  }
  if (op === 'scroll') {
    const ref = get('ref', 200);
    if (ref instanceof Error) return { error: ref.message };
    const direction = args.direction;
    if (direction !== undefined && direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') return { error: say(E.errDirectionEnum) };
    if (ref === undefined && direction === undefined) return { error: say(E.errRefOrDirection) };
    const pages = args.pages;
    if (pages !== undefined && (typeof pages !== 'number' || !Number.isFinite(pages) || pages < 0.1 || pages > 10)) return { error: say(E.errPagesRange) };
    return { action: { op, tabId: id, ...(ref !== undefined ? { ref } : {}), ...(direction !== undefined ? { direction } : {}), ...(pages !== undefined ? { pages } : {}) } };
  }
  if (op === 'fill') {
    const list = args.fields;
    if (!Array.isArray(list) || list.length < 1 || list.length > 20) return { error: say(E.errFieldsList) };
    const fields: BrowserFillField[] = [];
    for (const [index, raw] of list.entries()) {
      const entry = raw as Record<string, unknown> | null;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: say(E.errFieldEntry)(index) };
      const ref = text(entry, 'ref', 200, true, language);
      if (ref instanceof Error) return { error: `fields[${index}] ${ref.message}` };
      const { value, values } = entry;
      if ((value === undefined) === (values === undefined)) return { error: say(E.errFieldValueOrValues)(index) };
      if (value !== undefined) {
        if (typeof value !== 'string') return { error: say(E.errFieldValueString)(index) };
        if (value.length > 20_000) return { error: say(E.errFieldValueLong)(index) };
        fields.push({ ref: ref!, value });
      } else {
        if (!Array.isArray(values) || values.length > 100 || values.some(item => typeof item !== 'string' || item.length > 20_000)) return { error: say(E.errFieldValuesList)(index) };
        fields.push({ ref: ref!, values: values as string[] });
      }
    }
    return { action: { op, tabId: id, fields } };
  }
  if (op === 'upload') {
    const ref = get('ref', 200, true);
    if (ref instanceof Error) return { error: ref.message };
    const paths = args.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 5 || paths.some(item => typeof item !== 'string' || !item || item.length > 4096)) return { error: say(E.errPathsList) };
    return { action: { op, tabId: id, ref: ref!, files: paths as string[] } };
  }
  if (op === 'network') {
    const requestId = get('requestId', 200);
    const contains = get('contains', 200);
    const bad = first(requestId, contains);
    if (bad) return { error: bad.message };
    for (const key of ['failedOnly', 'all']) if (args[key] !== undefined && typeof args[key] !== 'boolean') return { error: say(E.errBooleanNeun)(key) };
    return { action: { op, tabId: id, ...(requestId !== undefined ? { requestId: requestId as string } : {}), ...(contains !== undefined ? { contains: contains as string } : {}),
      ...(args.failedOnly === true ? { failedOnly: true } : {}), ...(args.all === true ? { all: true } : {}) } };
  }
  if (op === 'wait') {
    const waitText = get('text', 200);
    const selector = get('selector', 200);
    const ref = get('ref', 200);
    const bad = first(waitText, selector, ref);
    if (bad) return { error: bad.message };
    // Allow at most one text, selector or ref condition. Without one, wait the specified seconds.
    if ([waitText, selector, ref].filter(item => item !== undefined).length > 1) return { error: say(E.errWaitOne) };
    if (args.gone !== undefined && typeof args.gone !== 'boolean') return { error: say(E.errBoolean)('gone') };
    const seconds = args.seconds;
    if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 1 || seconds > 15)) return { error: say(E.errSecondsRange) };
    return { action: { op, tabId: id, ...(waitText !== undefined ? { text: waitText as string } : selector !== undefined ? { selector: selector as string } : ref !== undefined ? { ref: ref as string } : {}),
      ...(args.gone === true ? { gone: true } : {}), ...(seconds !== undefined ? { seconds } : {}) } };
  }
  if (op === 'close' || op === 'logins' || op === 'profiles' || op === 'cookies') return { action: { op, tabId: id } };
  if (op === 'clear-site-data') {
    const kinds = args.kinds;
    if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.every(kind => SITE_DATA_KINDS.includes(kind)))) return { error: say(E.siteDataKindsInvalid) };
    return { action: { op, tabId: id, ...(kinds !== undefined ? { kinds } : {}) } };
  }
  // Never accept grant as a tool argument. Only the backend attaches it after human approval.
  if (op === 'fill-login') {
    const login = get('id', 200, true);
    if (login instanceof Error) return { error: login.message };
    if (args.part !== undefined && args.part !== 'login' && args.part !== 'code') return { error: say(E.errPartEnum) };
    return { action: { op, tabId: id, id: login!, ...(args.part === 'code' ? { part: 'code' as const } : {}) } };
  }
  if (op === 'fill-profile') {
    const profile = get('id', 200, true);
    if (profile instanceof Error) return { error: profile.message };
    const section = args.section;
    if (section !== undefined && (typeof section !== 'number' || !Number.isInteger(section) || section < 1 || section > BROWSER_FILL_LIMITS.fields)) return { error: say(E.errSectionRange) };
    return { action: { op, tabId: id, id: profile!, ...(section !== undefined ? { section } : {}) } };
  }
  if (op === 'resize') {
    const width = args.width;
    if (width !== 'full' && width !== 'desktop' && width !== 'tablet' && width !== 'phone') return { error: say(E.errWidthEnum) };
    return { action: { op, tabId: id, width } };
  }
  // Return only the start marker. The service splits handoffs into handoff-start, wait and end.
  if (op === 'handoff-start') {
    const reason = get('reason', 300, true);
    if (reason instanceof Error) return { error: reason.message };
    return { action: { op, tabId: id, reason: reason! } };
  }
  if (op === 'type') {
    const ref = get('ref', 200, false);
    const html = args.html;
    // With html, default omitted text to an empty string so the page can substitute the HTML textContent.
    const value = html !== undefined && args.text === undefined ? '' : args.text;
    const bad = first(ref);
    if (bad) return { error: bad.message };
    if (typeof value !== 'string') return { error: say(E.errNotString)('text') };
    if (value.length > TYPE_TEXT_MAX) return { error: say(E.errTooLong)('text', TYPE_TEXT_MAX) };
    if (html !== undefined && typeof html !== 'string') return { error: say(E.errNotString)('html') };
    if (typeof html === 'string' && html.length > TYPE_TEXT_MAX) return { error: say(E.errTooLong)('html', TYPE_TEXT_MAX) };
    if (args.submit !== undefined && typeof args.submit !== 'boolean') return { error: say(E.errBoolean)('submit') };
    if (args.paste !== undefined && typeof args.paste !== 'boolean') return { error: say(E.errBoolean)('paste') };
    if (html !== undefined && args.paste !== true) return { error: say(E.errHtmlNeedsPaste) };
    return { action: { op, tabId: id, ...(ref !== undefined ? { ref: ref as string } : {}), text: value, ...(html ? { html } : {}), ...(args.submit === true ? { submit: true } : {}), ...(args.paste === true ? { paste: true } : {}) } };
  }
  if (op === 'press') {
    const key = get('key', 100, true);
    if (key instanceof Error) return { error: key.message };
    return { action: { op, tabId: id, key: key! } };
  }
  // dialog
  const answer = get('text', 2000);
  if (answer instanceof Error) return { error: answer.message };
  if (typeof args.accept !== 'boolean') return { error: say(E.errBooleanNeun)('accept') };
  return { action: { op: 'dialog', tabId: id, accept: args.accept, ...(answer !== undefined ? { text: answer } : {}) } };
}

/** Evidence directory under <data>/browser-evidence/<chat>/<request>. */
export function evidenceFolder(directory: string, sessionId: string, turnId: string): string {
  if (!ID.test(sessionId) || !ID.test(turnId)) throw new WireError(wire('wireExtra.browser.badSessionTurn'), '대화나 요청 번호를 확인해 줘.');
  return join(directory, BROWSER_EVIDENCE_FOLDER, sessionId, turnId);
}

async function put(path: string, data: Buffer): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, data, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Write a full capture and thumbnail. Clean up partial files and throw if either write fails. */
export async function writeCapture(directory: string, sessionId: string, turnId: string, captureId: string, image: { data: string; thumb: string }): Promise<void> {
  if (!CAPTURE_ID.test(captureId)) throw new WireError(wire('wireExtra.browser.badCaptureId'), '캡처 번호를 확인해 줘.');
  const folder =evidenceFolder(directory, sessionId, turnId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await put(join(folder, `${captureId}.jpg`), Buffer.from(image.data, 'base64'));
    await put(join(folder, `${captureId}.thumb.jpg`), Buffer.from(image.thumb, 'base64'));
  } catch (error) {
    await rm(join(folder, `${captureId}.jpg`), { force: true }).catch(() => undefined);
    await rm(join(folder, `${captureId}.thumb.jpg`), { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Write only the full action step image. Clean up partial files and throw on failure. */
export async function writeStepImage(directory: string, sessionId: string, turnId: string, id: string, base64: string): Promise<void> {
  if (!CAPTURE_ID.test(id)) throw new WireError(wire('wireExtra.browser.badImageId'), '그림 번호를 확인해 줘.');
  const folder = evidenceFolder(directory, sessionId, turnId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try { await put(join(folder, `${id}.jpg`), Buffer.from(base64, 'base64')); }
  catch (error) {
    await rm(join(folder, `${id}.jpg`), { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Allow browser-capture reads for this request's captures, action step images and risky action approval card images.
 * Step and approval images lack thumbnail files.
 */
export function captureListed(turn: Pick<Turn, 'browser' | 'approvals'> | undefined, captureId: string, thumb: boolean): boolean {
  if (turn?.browser?.captures.some(item => item.id === captureId)) return true;
  if (thumb) return false;
  if (turn?.browser?.steps?.some(item => item.image?.id === captureId)) return true;
  return turn?.approvals?.some(item => item.kind === 'browser-action' && item.browserAction?.image?.id === captureId) === true;
}

/** Return a capture file as a data URL for browser-capture. */
export async function readCapture(directory: string, sessionId: string, turnId: string, captureId: string, thumb: boolean): Promise<{ dataUrl: string }> {
  if (!CAPTURE_ID.test(captureId)) throw new WireError(wire('wireExtra.browser.badCaptureId'), '캡처 번호를 확인해 줘.');
  const file =join(evidenceFolder(directory, sessionId, turnId), thumb ? `${captureId}.thumb.jpg` : `${captureId}.jpg`);
  let bytes: Buffer;
  try { bytes = await readFile(file); }
  catch { throw new WireError(wire('wireExtra.browser.captureGone'), '캡처 파일을 찾을 수 없어. 지워졌을 수 있어.'); }
  return { dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}` };
}

async function folderBytes(folder: string): Promise<{ bytes: number; newest: number }> {
  let bytes = 0;
  let newest = 0;
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const info = await stat(join(folder, name)).catch(() => undefined);
    if (!info?.isFile()) continue;
    bytes += info.size;
    newest = Math.max(newest, info.mtimeMs);
  }
  return { bytes, newest };
}

/**
 * Over the evidence limit, remove oldest request folders first. Check isActive with the absolute path immediately before deletion to protect active browser calls.
 * Allow active folders alone to exceed the limit. Each request is bounded by 60 images at 250 KB each and 20 captures.
 */
export async function pruneEvidence(directory: string, isActive: (path: string) => boolean = () => false): Promise<void> {
  const root = join(directory, BROWSER_EVIDENCE_FOLDER);
  const folders: Array<{ path: string; bytes: number; newest: number }> = [];
  for (const sessionId of await readdir(root).catch(() => [] as string[])) {
    for (const turnId of await readdir(join(root, sessionId)).catch(() => [] as string[])) {
      const path = join(root, sessionId, turnId);
      folders.push({ path, ...await folderBytes(path) });
    }
  }
  let total = folders.reduce((sum, item) => sum + item.bytes, 0);
  for (const item of folders.sort((a, b) => a.newest - b.newest)) {
    if (total <= BROWSER_EVIDENCE_LIMIT) break;
    if (isActive(item.path)) continue;
    await rm(item.path, { recursive: true, force: true }).catch(() => undefined);
    total -= item.bytes;
  }
}

/** Remove the chat's evidence directory when deleting the chat. */
export async function removeSessionEvidence(directory: string, sessionId: string): Promise<void> {
  if (!ID.test(sessionId)) return;
  await rm(join(directory, BROWSER_EVIDENCE_FOLDER, sessionId), { recursive: true, force: true });
}

/** Use lstat to require a real directory. Never follow or delete symlinks. */
async function isRealFolder(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() === true;
}

/** In a real request directory, delete only regular files verified with lstat and remove the empty directory. */
async function removeDownloadFolder(path: string): Promise<void> {
  if (!await isRealFolder(path)) return;
  for (const name of await readdir(path).catch(() => [] as string[])) {
    const file = join(path, name);
    if ((await lstat(file).catch(() => null))?.isFile()) await unlink(file).catch(() => undefined);
  }
  await rmdir(path).catch(() => undefined);
}

/** Above 1 GB of downloads, remove oldest request folders first. Recheck isActive with the absolute path just before deletion and skip active folders. */
export async function pruneDownloads(directory: string, isActive: (path: string) => boolean): Promise<void> {
  const root = join(directory, BROWSER_DOWNLOADS_FOLDER);
  if (!await isRealFolder(root)) return;
  const folders: Array<{ path: string; bytes: number; newest: number }> = [];
  for (const sessionId of await readdir(root).catch(() => [] as string[])) {
    if (!await isRealFolder(join(root, sessionId))) continue;
    for (const turnId of await readdir(join(root, sessionId)).catch(() => [] as string[])) {
      const path = join(root, sessionId, turnId);
      if (!await isRealFolder(path)) continue;
      folders.push({ path, ...await folderBytes(path) });
    }
  }
  let total = folders.reduce((sum, item) => sum + item.bytes, 0);
  for (const item of folders.sort((a, b) => a.newest - b.newest)) {
    if (total <= BROWSER_DOWNLOADS_LIMIT) break;
    if (isActive(item.path)) continue;
    await removeDownloadFolder(item.path);
    total -= item.bytes;
  }
}

/** Remove the chat's downloads when deleting it. */
export async function removeSessionDownloads(directory: string, sessionId: string): Promise<void> {
  if (!ID.test(sessionId)) return;
  const root = join(directory, BROWSER_DOWNLOADS_FOLDER);
  const session = join(root, sessionId);
  if (!await isRealFolder(root) || !await isRealFolder(session)) return;
  for (const turnId of await readdir(session).catch(() => [] as string[])) await removeDownloadFolder(join(session, turnId));
  await rmdir(session).catch(() => undefined);
}

/** Localize missing-image reasons via browser.evidence.noImage.* in the export language. Fall back for unknown values. */
function noImageReason(step: TurnBrowserStep, language: UiLanguage): string {
  const human = step.op === 'handoff-start' || step.op === 'handoff-end' || step.op === 'takeover-start' || step.op === 'takeover-end';
  if (step.noImage === 'human') return browserText.in(language, human ? 'browser.evidence.noImage.humanTurn' : 'browser.evidence.noImage.humanTab');
  const key = `browser.evidence.noImage.${step.noImage}`;
  return step.noImage && browserText.has(key) ? browserText.in(language, key as 'browser.evidence.noImage.external') : browserText.in(language, 'browser.evidence.noImage.default');
}

/** Localize human control steps via BROWSER_STEP_LABEL_KEYS like stepLabel in browser-evidence.ts. Preserve stored labels for unmapped steps. */
function stepLabelText(step: TurnBrowserStep, language: UiLanguage): string {
  if (!Object.hasOwn(BROWSER_STEP_LABEL_KEYS, step.op)) return step.label;
  if (step.op === 'handoff-start' && step.reason) return browserText.in(language, BROWSER_STEP_REASON_LABEL_KEY, { reason: step.reason });
  return browserText.in(language, BROWSER_STEP_LABEL_KEYS[step.op as keyof typeof BROWSER_STEP_LABEL_KEYS]);
}

/** Escape & < > " ' in dictionary text for HTML. */
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

const RECORD_SCRIPT = [
  '(function () {',
  'var steps = JSON.parse(document.getElementById("steps").textContent || "[]");',
  'var T = JSON.parse(document.getElementById("texts").textContent || "{}");',
  'var dropped = Number(document.getElementById("dropped").textContent || "0");',
  'var stage = document.getElementById("stage");',
  'var info = document.getElementById("info");',
  'var note = document.getElementById("note");',
  'var play = document.getElementById("play");',
  'var index = 0; var timer = null;',
  'function dot(box, point, cls) {',
  '  var d = document.createElement("span"); d.className = "dot " + cls; d.title = T.point;',
  '  d.style.left = (point.x * 100) + "%"; d.style.top = (point.y * 100) + "%"; box.appendChild(d);',
  '}',
  'function show() {',
  '  var s = steps[index];',
  '  while (stage.firstChild) stage.removeChild(stage.firstChild);',
  '  if (!s) { info.textContent = T.noSteps; return; }',
  '  if (s.src) {',
  '    var box = document.createElement("div"); box.className = "box";',
  '    var img = document.createElement("img"); img.src = s.src; box.appendChild(img);',
  '    if (s.point) dot(box, s.point, "from");',
  '    if (s.to) dot(box, s.to, "to");',
  '    stage.appendChild(box);',
  '  } else {',
  '    var empty = document.createElement("div"); empty.className = "empty"; empty.textContent = s.reason || T.noImage; stage.appendChild(empty);',
  '  }',
  '  var time = new Date(s.at); var clock = isNaN(time.getTime()) ? "" : time.toLocaleTimeString();',
  '  info.textContent = (index + 1) + "/" + steps.length + " \\u00b7 " + clock + " \\u00b7 " + s.label + " \\u00b7 " + s.outcome;',
  '  note.textContent = (s.url ? s.url : "") + (s.moved ? " \\u00b7 " + T.moved : "") + (dropped && index === steps.length - 1 ? " \\u00b7 " + T.dropped.replace("{n}", dropped) : "");',
  '}',
  'function go(next) { if (!steps.length) return; index = Math.max(0, Math.min(steps.length - 1, next)); show(); }',
  'function stop() { if (timer) { clearInterval(timer); timer = null; } play.textContent = T.play; }',
  'function toggle() {',
  '  if (timer) { stop(); return; }',
  '  if (index >= steps.length - 1) go(0);',
  '  play.textContent = T.pause;',
  '  timer = setInterval(function () { if (index >= steps.length - 1) { stop(); return; } go(index + 1); }, 1200);',
  '}',
  'document.getElementById("prev").addEventListener("click", function () { stop(); go(index - 1); });',
  'document.getElementById("next").addEventListener("click", function () { stop(); go(index + 1); });',
  'play.addEventListener("click", toggle);',
  'document.addEventListener("keydown", function (e) {',
  '  if (e.key === "ArrowLeft") { stop(); go(index - 1); } else if (e.key === "ArrowRight") { stop(); go(index + 1); }',
  '});',
  'go(0);',
  '})();',
].join('\n');

/** Escape < so embedded JSON cannot close the script block. */
const safeJson = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * Export action history as one HTML file. Store steps in a non-executable JSON block and populate UI text exclusively via textContent.
 * readImage returns JPEG bytes for a step image ID or undefined. Keep subsequent steps text-only once total image bytes exceed 30 MB.
 * Use the exporter's display language for titles, buttons, instructions, playback script messages and lang. Default to Korean.
 */
export async function buildRecordHtml(steps: TurnBrowserStep[], stepsDropped: number, readImage: (id: string) => Promise<Buffer | undefined>, language: UiLanguage = 'ko'): Promise<string> {
  let bytes = 0;
  const rows: unknown[] = [];
  for (const step of steps) {
    let src: string | undefined;
    let reason: string | undefined;
    if (step.image) {
      const data = await readImage(step.image.id).catch(() => undefined);
      if (!data) reason = browserText.in(language, 'browser.evidence.record.erased');
      else if (bytes + data.length > BROWSER_RECORD_IMAGE_BYTES) reason = wireText.in(language, 'wireExtra.browser.record.sizeLimit');
      else { bytes += data.length; src = `data:image/jpeg;base64,${data.toString('base64')}`; }
    } else reason = noImageReason(step, language);
    rows.push({ n: step.n, at: step.at, label: stepLabelText(step, language), outcome: step.outcome, url: step.url,
      ...(src ? { src } : { reason: reason ?? browserText.in(language, 'browser.evidence.noImage.default') }),
      ...(step.point ? { point: step.point } : {}), ...(step.to ? { to: step.to } : {}), ...(step.moved ? { moved: true } : {}) });
  }
  const style = 'body{font:14px system-ui,sans-serif;margin:16px;background:#fafafa;color:#222}'
    + '.warn{padding:8px 12px;background:#fff4d6;border:1px solid #e0c36a;margin:8px 0}'
    + '.bar{display:flex;gap:8px;align-items:center;margin:8px 0}'
    + '.box{position:relative;display:inline-block;max-width:100%;border:1px solid #ccc}'
    + '.box img{display:block;max-width:100%;height:auto}'
    + '.dot{position:absolute;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;border:3px solid #e5322d;background:rgba(229,50,45,.25);box-sizing:border-box}'
    + '.dot.to{border-color:#1f7ae0;background:rgba(31,122,224,.25)}'
    + '.empty{padding:48px 16px;border:1px dashed #aaa;color:#555;text-align:center}'
    + '#note{color:#666;font-size:12px;word-break:break-all}';
  const title = browserText.in(language, 'browser.evidence.record.aria');
  // The playback script fills text via textContent only and replaces {n} with a number.
  const texts = {
    point: browserText.in(language, 'browser.evidence.record.point'),
    noSteps: wireText.in(language, 'wireExtra.browser.record.noSteps'),
    noImage: browserText.in(language, 'browser.evidence.noImage.default'),
    moved: browserText.in(language, 'browser.evidence.record.moved'),
    dropped: wireText.in(language, 'wireExtra.browser.record.dropped', { n: '{n}' }),
    play: browserText.in(language, 'browser.evidence.record.play'),
    pause: browserText.in(language, 'browser.evidence.record.pause'),
  };
  return [
    '<!doctype html>',
    `<html lang="${language}"><head><meta charset="utf-8">`,
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${style}</style></head><body>`,
    `<h1>${escapeHtml(title)}</h1>`,
    `<p class="warn">${escapeHtml(wireText.in(language, 'wireExtra.browser.record.warn'))}</p>`,
    `<div class="bar"><button id="prev" type="button">${escapeHtml(browserText.in(language, 'browser.evidence.record.prev'))}</button><button id="play" type="button">${escapeHtml(texts.play)}</button><button id="next" type="button">${escapeHtml(browserText.in(language, 'browser.evidence.record.next'))}</button><span id="info"></span></div>`,
    '<div id="stage"></div>',
    '<p id="note"></p>',
    `<script type="application/json" id="texts">${safeJson(texts)}</script>`,
    `<script type="application/json" id="steps">${safeJson(rows)}</script>`,
    `<script type="application/json" id="dropped">${Math.max(0, Math.floor(stepsDropped))}</script>`,
    `<script>${RECORD_SCRIPT}</script>`,
    '</body></html>',
    '',
  ].join('\n');
}
