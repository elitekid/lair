// build.mjs and build-web.mjs check UI dictionaries before emitting output.
//  - fillHtml validates data-i18n keys and fills HTML with Korean text that survives script failures. Pass runtime to reject keys unknown to the runtime translator.
//  - checkDictionaryTypes uses tsconfig options to catch missing English keys and argument mismatches.
//  - checkMigrated finds Hangul outside comments in files listed in src/shared/i18n/migrated.ts.
//  - reportRemaining groups literals by log, wire message, lookup table, keep marker or unclassified and fails on unclassified entries.
import { buildSync } from 'esbuild';
import ts from 'typescript';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DICT_DIR = join(ROOT, 'src/shared/i18n');
const HANGUL = /[가-힣]/;
const ATTRIBUTES = { 'data-i18n-title': 'title', 'data-i18n-placeholder': 'placeholder', 'data-i18n-aria-label': 'aria-label', 'data-i18n-desc-local': 'data-desc-local', 'data-i18n-desc-remote': 'data-desc-remote' };
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

function fail(errors) {
  throw new Error(`다국어 검사 실패 ${errors.length}건\n${errors.map(error => `  ${error}`).join('\n')}`);
}

// ---- Dictionary loading ----

let dictionary;
/** Bundle each dictionary with esbuild and read its t export. Map keys to { text: argument-free Korean text or null, args: whether arguments are required }. */
function loadDictionary() {
  if (dictionary) return dictionary;
  const files = readdirSync(DICT_DIR).filter(name => name.endsWith('.ts') && name !== 'core.ts' && name !== 'migrated.ts');
  const out = mkdtempSync(join(tmpdir(), 'lair-i18n-'));
  const map = new Map();
  try {
    const require = createRequire(import.meta.url);
    buildSync({ entryPoints: files.map(name => join(DICT_DIR, name)), outdir: out, bundle: true, platform: 'node', format: 'cjs', outExtension: { '.js': '.cjs' }, logLevel: 'silent' });
    for (const name of files) {
      const loaded = require(join(out, name.replace(/\.ts$/, '.cjs')));
      const t = loaded.t;
      if (!t || typeof t.keys !== 'function') throw new Error(`${name} 에 export t 가 없어.`);
      for (const key of t.keys()) {
        const text = t.plain(key);
        map.set(key, { text: text ?? null, args: text === undefined });
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  dictionary = map;
  return map;
}

let runtimeLookups;
/** Bundle both static HTML lookups once. Use staticText from i18n-dom.ts for renderer and webStaticText from language.ts for web. */
export function loadRuntimeLookups() {
  if (runtimeLookups) return runtimeLookups;
  const entries = { renderer: join(ROOT, 'src/renderer/i18n-dom.ts'), web: join(ROOT, 'src/web/language.ts') };
  const out = mkdtempSync(join(tmpdir(), 'lair-i18n-runtime-'));
  try {
    const require = createRequire(import.meta.url);
    // Name entries renderer.cjs and web.cjs to avoid nested output paths relative to the common parent.
    buildSync({ entryPoints: entries, outdir: out, bundle: true, platform: 'node', format: 'cjs', outExtension: { '.js': '.cjs' }, logLevel: 'silent' });
    const renderer = require(join(out, 'renderer.cjs')).staticText;
    const web = require(join(out, 'web.cjs')).webStaticText;
    if (typeof renderer !== 'function') throw new Error('src/renderer/i18n-dom.ts 에 export staticText 가 없어.');
    if (typeof web !== 'function') throw new Error('src/web/language.ts 에 export webStaticText 가 없어.');
    runtimeLookups = { renderer, web };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  return runtimeLookups;
}

// ---- HTML ----

function lineOf(source, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

/** Mask comments and script/style contents with equal-length spaces to preserve tag offsets. */
function maskHtml(html) {
  const blank = text => text.replace(/[^\n]/g, ' ');
  return html
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi, (_whole, open, _name, body, close) => open + blank(body) + close);
}

function escapeText(value) { return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escapeAttribute(value) { return escapeText(value).replace(/"/g, '&quot;'); }

const NAMED_REFERENCES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
/** Decode HTML attribute references (&#46; &#x2e; &amp; etc.) and preserve unknown named references. */
function decodeReferences(value) {
  return value.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (whole, dec, hex, name) => {
    if (name) return NAMED_REFERENCES[name] ?? whole;
    const code = dec !== undefined ? Number(dec) : parseInt(hex, 16);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const SPACE = /[\s]/;
/**
 * Read the opening tag at '<' in masked[start]. Return lowercase names, decoded values and start/end offsets for each attribute.
 * Keep the first occurrence of each attribute per HTML rules. Return null if there is no tag.
 */
function parseStartTag(masked, start) {
  const head = /^<([a-zA-Z][^\s/>]*)/.exec(masked.slice(start, start + 200));
  if (!head) return null;
  let i = start + head[0].length;
  const attrs = [];
  let lastEnd = i;
  while (i < masked.length) {
    while (i < masked.length && (SPACE.test(masked[i]) || masked[i] === '/')) i++;
    if (i >= masked.length) return null;
    if (masked[i] === '>') break;
    const attrStart = i;
    while (i < masked.length && !SPACE.test(masked[i]) && masked[i] !== '=' && masked[i] !== '>' && !(masked[i] === '/' && masked[i + 1] === '>')) i++;
    const rawName = masked.slice(attrStart, i);
    let j = i;
    while (j < masked.length && SPACE.test(masked[j])) j++;
    let value = '';
    let valueStart = -1;
    let valueEnd = -1;
    if (masked[j] === '=') {
      j++;
      while (j < masked.length && SPACE.test(masked[j])) j++;
      valueStart = j;
      if (masked[j] === '"' || masked[j] === "'") {
        const close = masked.indexOf(masked[j], j + 1);
        if (close < 0) return null;
        value = masked.slice(j + 1, close);
        j = close + 1;
      } else {
        const begin = j;
        while (j < masked.length && !SPACE.test(masked[j]) && masked[j] !== '>') j++;
        value = masked.slice(begin, j);
      }
      valueEnd = j;
      i = j;
    }
    if (!rawName) { i++; continue; }
    const name = rawName.toLowerCase();
    if (!attrs.some(item => item.name === name)) attrs.push({ name, value: decodeReferences(value), start: attrStart, end: i, valueStart, valueEnd });
    lastEnd = i;
  }
  return { tagName: head[1].toLowerCase(), attrs, end: i + 1, insertAt: lastEnd };
}

/** Validate data-i18n attributes, fill Korean values and throw all errors together. Return HTML unchanged when data-i18n is absent. */
export function fillHtml(html, { file = 'html', runtime } = {}) {
  if (!/data-i18n/i.test(html)) return html;
  const dict = loadDictionary();
  const masked = maskHtml(html);
  const errors = [];
  const edits = [];
  const lookup = (key, line, attribute) => {
    const entry = dict.get(key);
    if (!entry) { errors.push(`${file}:${line} ${attribute} 키가 사전에 없어: ${key}`); return undefined; }
    if (entry.args || entry.text === null) { errors.push(`${file}:${line} ${attribute} 키에 인자가 있어(인자 없는 키만 쓴다): ${key}`); return undefined; }
    if (runtime && runtime(key) === undefined) { errors.push(`${file}:${line} ${attribute} 키를 실행 때 번역기가 몰라(영어 화면에 한국어가 남는다): ${key}`); return undefined; }
    return entry.text;
  };
  let from = 0;
  for (;;) {
    const start = masked.indexOf('<', from);
    if (start < 0) break;
    from = start + 1;
    const tag = parseStartTag(masked, start);
    if (!tag) continue;
    from = tag.end;
    if (!tag.attrs.some(attr => attr.name.startsWith('data-i18n'))) continue;
    const line = lineOf(html, start);
    const attribute = name => tag.attrs.find(attr => attr.name === name);
    const setAttribute = (name, value) => {
      const quoted = `"${escapeAttribute(value)}"`;
      const existing = attribute(name);
      if (!existing) edits.push({ start: tag.insertAt, end: tag.insertAt, text: ` ${name}=${quoted}` });
      else if (existing.valueStart < 0) edits.push({ start: existing.start, end: existing.end, text: `${html.slice(existing.start, existing.end)}=${quoted}` });
      else edits.push({ start: existing.valueStart, end: existing.valueEnd, text: quoted });
    };
    for (const attr of tag.attrs) {
      const name = attr.name;
      if (!name.startsWith('data-i18n')) continue;
      // <html data-i18n-pending> marks pending localization and needs no dictionary lookup.
      if (name === 'data-i18n-pending') continue;
      const key = attr.value;
      if (name === 'data-i18n') {
        const text = lookup(key, line, name);
        if (VOID_TAGS.has(tag.tagName)) { errors.push(`${file}:${line} data-i18n 은 글 요소에만 단다(<${tag.tagName}>): ${key}`); continue; }
        const close = new RegExp(`^</${tag.tagName}\\s*>`, 'i');
        const next = masked.indexOf('<', tag.end);
        const textEnd = next < 0 ? masked.length : next;
        if (!close.test(masked.slice(textEnd))) { errors.push(`${file}:${line} data-i18n 을 단 <${tag.tagName}> 안에 자식 요소가 있어: ${key}`); continue; }
        if (text !== undefined) edits.push({ start: tag.end, end: textEnd, text: escapeText(text) });
      } else if (ATTRIBUTES[name]) {
        const text = lookup(key, line, name);
        if (text !== undefined) setAttribute(ATTRIBUTES[name], text);
      } else {
        errors.push(`${file}:${line} 모르는 속성이야: ${name}`);
      }
    }
  }
  if (errors.length) fail(errors);
  let result = html;
  for (const edit of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
}

// ---- Dictionary type checking ----

/**
 * Type-check src/shared/i18n/*.ts with tsconfig options including strict. Only defineEn types catch missing English keys
 * and mismatched arguments. Since esbuild skips type checking, fail here and ignore errors outside the dictionaries.
 */
export function checkDictionaryTypes() {
  const config = ts.readConfigFile(join(ROOT, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(`tsconfig.json 을 읽지 못했어: ${ts.flattenDiagnosticMessageText(config.error.messageText, '\n')}`);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
  const files = readdirSync(DICT_DIR).filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts')).map(name => join(DICT_DIR, name));
  const program = ts.createProgram(files, { ...parsed.options, noEmit: true });
  const errors = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) { errors.push(`${relative(ROOT, file)} 를 읽지 못했어`); continue; }
    for (const diagnostic of [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]) {
      const where = diagnostic.start === undefined ? '' : `:${source.getLineAndCharacterOfPosition(diagnostic.start).line + 1}`;
      errors.push(`${relative(ROOT, file)}${where} TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`);
    }
  }
  if (errors.length) fail(errors);
}

// ---- Migration checks ----

function migratedFiles() {
  const path = join(DICT_DIR, 'migrated.ts');
  if (!existsSync(path)) return [];
  const source = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const body = /MIGRATED_FILES[^=]*=\s*\[([\s\S]*?)\]/.exec(source)?.[1] ?? '';
  return [...body.matchAll(/'([^']+)'|"([^"]+)"/g)].map(match => match[1] ?? match[2]);
}

/** Collect { line, text } for string and template literals containing Hangul outside comments. */
function hangulLiterals(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = [];
  const visit = node => {
    const kind = node.kind;
    if (kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
      || kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle || kind === ts.SyntaxKind.TemplateTail) {
      if (HANGUL.test(node.text)) found.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, text: node.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Report all remaining Hangul outside comments in MIGRATED_FILES before throwing. */
export function checkMigrated() {
  const errors = [];
  for (const rel of migratedFiles()) {
    const path = join(ROOT, rel);
    if (!existsSync(path)) { errors.push(`${rel} 옮김 목록에 있으나 파일이 없어`); continue; }
    const source = readFileSync(path, 'utf8');
    if (rel.endsWith('.html')) {
      // Allow Hangul only in comments. Settings search keywords moved from the data-keywords exception to the dictionary.
      const blank = text => text.replace(/[^\n]/g, ' ');
      const masked = source.replace(/<!--[\s\S]*?-->/g, blank);
      masked.split('\n').forEach((text, index) => { if (HANGUL.test(text)) errors.push(`${rel}:${index + 1}:${text.trim().slice(0, 40)}`); });
    } else {
      for (const hit of hangulLiterals(path, source)) errors.push(`${rel}:${hit.line}:${hit.text.replace(/\s+/g, ' ').slice(0, 40)}`);
    }
  }
  if (errors.length) fail(errors);
}

export function tsFiles(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') result.push(...tsFiles(path)); }
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) result.push(path);
  }
  return result;
}

// ---- Remaining Hangul ----
// Classify renderer, web and desktop literals as logs, wire messages, comparison text, language tables or explicit keeps. Fail on unknowns.

/** Register logging functions per file here for text confined to lair.log or diagnostic app errors. */
const RECORDERS_ANY = ['console.log', 'console.info', 'console.warn', 'console.error', 'console.debug'];
const RECORDERS = {
  'src/desktop/main.ts': ['logLine', 'pendingBootLines.push', 'reportMainError'],
  'src/desktop/single-instance.ts': ['logLine'],
  // MCP secret handling uses the same logging calls as its original main.ts implementation.
  'src/desktop/mcp-secret-keys.ts': ['logLine'],
  // Linked account keys retain the logging calls from main.ts.
  'src/desktop/provider-key-ipc.ts': ['logLine'],
  // Remote and SSH connections use the same logging calls as main.ts.
  'src/desktop/remote-connect.ts': ['logLine'],
  'src/desktop/remote-routes/ssh-connect.ts': ['deps.log'],
  'src/desktop/ui-zoom.ts': ['deps.log'],
  // Logs for the connection registry, target sessions, window switching and saved window lists across hosts.
  'src/desktop/targets/connection-registry.ts': ['deps.log'],
  'src/desktop/targets/computers-ipc.ts': ['deps.log'],
  'src/desktop/targets/target-sessions.ts': ['deps.log'],
  'src/desktop/theme/remote-view.ts': ['deps.log'],
  'src/desktop/targets/window-switch.ts': ['deps.log'],
  'src/desktop/work-window-state.ts': ['deps.log'],
  // Image checks before the first remote video frame retain the logging calls from main.ts.
  'src/desktop/remote-status-shown.ts': ['deps.log'],
  'src/desktop/lair-command-door.ts': ['log'],
  'src/desktop/speech.ts': ['logLine', 'reportError', 'options.reportError'],
  'src/desktop/terminal.ts': ['logLine', 'options.reportError'],
  'src/desktop/linux-relaunch.ts': ['log'],
  // Logs for shutdown scheduled after a request.
  'src/desktop/deferred-restart.ts': ['report', 'log'],
  'src/desktop/preview-browser.ts': ['log'],
  'src/desktop/browser/tab-store.ts': ['deps.log'],
  'src/desktop/browser/certificate-error.ts': ['deps.log'],
  'src/desktop/browser/debugger-domains.ts': ['target.log'],
  'src/desktop/browser/frames.ts': ['deps.log'],
  'src/desktop/browser/site-permissions.ts': ['log', 'deps.log'],
  'src/desktop/browser/downloads.ts': ['log', 'deps.log'],
  'src/desktop/browser/agent-downloads.ts': ['log'],
  'src/desktop/browser/history.ts': ['log', 'deps.log'],
  'src/desktop/browser/bookmarks.ts': ['log', 'deps.log'],
  'src/desktop/browser/vault.ts': ['deps.log'],
  'src/desktop/browser/login-capture.ts': ['deps.log'],
  'src/desktop/browser/qr-read.ts': ['deps.log'],
  'src/desktop/browser/tab-revive.ts': ['log'],
  // Shared proxy reference counting retains the logging calls from preview-browser.ts.
  'src/desktop/browser/shared-proxy.ts': ['log'],
  // Browser parking retains the logging calls from preview-browser.ts.
  'src/desktop/browser/park.ts': ['log'],
  'src/desktop/browser-storage-mode.ts': ['log'],
  'src/desktop/preview-proxy.ts': ['log'],
  'src/desktop/update/apply.ts': ['log'],
  'src/desktop/update/manager.ts': ['options.log', 'this.options.log'],
  'src/desktop/guest-mode.ts': ['deps.log'],
  'src/desktop/board.ts': ['deps.log'],
  'src/desktop/board-capture-ipc.ts': ['deps.log'],
  'src/desktop/backend-link.ts': ['deps.log'],
  'src/desktop/remote-pc.ts': ['deps.log'],
  'src/desktop/remote-browser.ts': ['deps.log'],
  'src/desktop/remote-lifecycle.ts': ['deps.log'],
  'src/desktop/remote-door.ts': ['deps.log'],
  'src/desktop/app-lifecycle.ts': ['deps.log'],
  'src/desktop/app-setting-actions.ts': ['deps.log'],
  'src/desktop/main-window.ts': ['deps.log', 'logLine', 'deps.reportMainError'],
  'src/desktop/backend-process.ts': ['deps.log'],
  'src/desktop/update-health.ts': ['logLine'],
  'src/desktop/update/windows.ts': ['logLine'],
  'src/desktop/records-flow.ts': ['logLine'],
  'src/host/remote-channels/records.ts': ['deps.log'],
  'src/host/remote-channels/downloads.ts': ['deps.log'],
  'src/host/remote-channels/files.ts': ['deps.log'],
  'src/desktop/host-keeper.ts': ['this.options.log'],
  'src/desktop/remote-host.ts': ['this.options.log'],
  'src/desktop/screen-host.ts': ['this.options.log'],
  'src/desktop/remote-guest.ts': ['this.hooks.log'],
};
/** Map call names to legacy Korean message argument positions. Apply wire imports (WIRE_SLOTS) only to desktop, backend and remote files. */
const SENTENCE_SLOTS = { 'src/desktop/main.ts': { doorRefusal: 2 }, 'src/desktop/remote-browse-channel.ts': { doorRefusal: 2 }, 'src/desktop/host-folder-browser.ts': { doorRefusal: 2 }, 'src/desktop/remote-pc.ts': { doorRefusal: 2 }, 'src/desktop/remote-canvas.ts': { doorRefusal: 2 },
  'src/desktop/remote-browser.ts': { doorRefusal: 2 }, 'src/desktop/browser/remote-library.ts': { doorRefusal: 2 }, 'src/desktop/browser/chrome/remote.ts': { doorRefusal: 2 }, 'src/desktop/remote-lifecycle.ts': { doorRefusal: 2 }, 'src/desktop/app-lifecycle.ts': { doorRefusal: 2 }, 'src/desktop/screen-host.ts': { screenProblem: 1 } };
const WIRE_SLOTS = { WireError: 1, wireLocal: 1 };
/**
 * Map backend and remote calls to [message index, key index] pairs. Count messages only when the same call passes wire(…) as the key.
 * Include a pair only when the definition confirms the key translates that message.
 */
const SENTENCE_PAIRS = {
  EngineFailure: [[0, 3]],
  McpOAuthError: [[1, 2]],
  PortOwnerError: [[0, 1]],
  RecoveryBusyError: [[1, 0]],
  Unreachable: [[1, 0]],
  abortError: [[0, 1]],
  'activity.notice': [[0, 1]],
  block: [[1, 2]],
  'deps.refuseWire': [[3, 2]],
  refuseWire: [[3, 2]],
  'deps.reportError': [[0, 1]],
  'this.reportError': [[0, 1]],
  empty: [[0, 2]],
  fail: [[0, 1]],
  // Host refusals use gateway gateRefusal(deps, code, key, message) and remote channel factory wireRefusal(code, key, message).
  gateRefusal: [[3, 2]],
  wireRefusal: [[2, 1]],
  guide: [[1, 2], [4, 5]],
  // recoverDelegationsAtBoot in delegation-restore.ts binds the session and 'held' to queueDelivery via (ids, message, key).
  holdDelivery: [[1, 2]],
  'input.onModeLimits': [[0, 1]],
  note: [[0, 1]],
  noteMcp: [[1, 3]],
  notice: [[0, 2]],
  refuse: [[0, 1]],
  setProgress: [[1, 2]],
  'this.holdQueue': [[1, 3]],
  'this.holdWaiting': [[2, 3]],
  // Scheduled items in the same session use holdWaiting(deps, session, item ID, message, key) in src/backend/folder-wait.ts.
  holdWaiting: [[3, 4]],
  'this.policyRefusal': [[0, 2]],
  // src/backend/delivery-queue.ts defines queueDelivery(changeDelivery, session, ids, status, message, key).
  queueDelivery: [[4, 5]],
  // holdForChainLimit(queue, items, message, key) in sub-sessions.ts creates a held queue at the child result chain limit.
  holdForChainLimit: [[2, 3]],
};
/** For comparison text and language tables, compare accepts either side of === or the first argument to includes, startsWith, endsWith or indexOf. tables uses 'variable' or 'variable.field'. */
const JUDGE = {
  'src/renderer/backend-text.ts': { compare: true, tables: ['HELD_REASON_EN', 'RECOVERY_REJECT_EN', 'FILE_NOTE_EN', 'FILE_NOTE_KO'] },
  'src/renderer/speech-text.ts': { compare: false, tables: ['TEXT.ko', 'KO_VOICE_PROBE'] },
  // Korean number words said by the downloadable voice; compared against the counters written after a number.
  'src/desktop/voice-spoken.ts': { compare: true, tables: ['KO'] },
  // ENGINE_TEXT_FILES also checks ko/en model text for delegated worker instructions, delivery reports and rule blocks.
  'src/backend/delegation/texts.ts': { compare: false, tables: ['DELEGATION_TEXT'] },
  // One-line app action descriptions paired as D(ko, en).
  'src/backend/app-action-descriptions.ts': { compare: false, tables: ['DESCRIPTIONS'] },
  // English app action parameter descriptions use the verbatim Korean argument descriptions as keys.
  'src/backend/app-action-args-english.ts': { compare: false, tables: ['APP_ACTION_ARGS_ENGLISH'] },
  // Korean action catalog descriptions written into app-actions.json.
  'src/backend/app-action-korean.ts': { compare: false, tables: ['APP_ACTION_KOREAN'] },
};
const KEEP = /^\/\*\s*i18n-keep:([\s\S]*)\*\/$/;
const CATEGORIES = { record: '기록', sentence: '전송 문장 칸', judge: '판정 원문·언어별 표', keep: '남김 표시', none: '미분류' };

/** Find an enclosing argument or array element from a literal or whole template through templates, +, ??, ||, parentheses, conditional results and as casts only. */
function directSlot(unit) {
  let node = unit;
  for (;;) {
    const parent = node.parent;
    if (!parent) return null;
    if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isTemplateSpan(parent) || ts.isTemplateExpression(parent)) { node = parent; continue; }
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)) { node = parent; continue; }
    if (ts.isConditionalExpression(parent) && parent.condition !== node) { node = parent; continue; }
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(node)) return { call: parent, index: parent.arguments.indexOf(node) };
    if (ts.isArrayLiteralExpression(parent)) return { array: parent, index: parent.elements.indexOf(node) };
    return null;
  }
}

function calleeText(file, call) { return call.expression.getText(file).replace(/\s+/g, ''); }

/** Match table membership by building a variable.field… path from the variable and ancestor properties. */
function inTable(node, tables) {
  const names = [];
  for (let at = node; at; at = at.parent) {
    if (ts.isPropertyAssignment(at)) names.unshift(ts.isStringLiteral(at.name) || ts.isIdentifier(at.name) ? at.name.text : '?');
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name)) {
      const path = [at.name.text, ...names].join('.');
      return tables.some(table => path === table || path.startsWith(`${table}.`));
    }
  }
  return false;
}

function isCompare(unit) {
  let node = unit;
  while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) {
    return [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(parent.operatorToken.kind);
  }
  return ts.isCallExpression(parent) && parent.arguments[0] === node && ts.isPropertyAccessExpression(parent.expression)
    && ['includes', 'startsWith', 'endsWith', 'indexOf'].includes(parent.expression.name.text);
}

/** Classify Hangul literals in one file and return { rows: [{ line, text, category }], errors }. */
export function classifyFile(rel, source) {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const recorders = new Set([...RECORDERS_ANY, ...(RECORDERS[rel] ?? [])]);
  const slots = { ...(SENTENCE_SLOTS[rel] ?? {}) };
  const wireNames = new Set();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !/(^|\/)i18n\/wire(\.js)?$/.test(statement.moduleSpecifier.text)) continue;
    for (const element of statement.importClause?.namedBindings?.elements ?? []) if (!element.propertyName) wireNames.add(element.name.text);
  }
  // Treat host like backend and remote because it builds remote refusals shared by desktop and server.
  const inServer = rel.startsWith('src/backend/') || rel.startsWith('src/remote/') || rel.startsWith('src/host/');
  if (rel.startsWith('src/desktop/') || inServer) for (const [name, index] of Object.entries(WIRE_SLOTS)) if (wireNames.has(name)) slots[name] = index;
  const judge = JUDGE[rel];
  const rows = [];
  const errors = [];
  const usedKeeps = new Set();
  const decided = new Map();
  const decide = unit => {
    // TypeScript attaches inline comments such as f(/* … */ 'text') to the preceding token. Check both positions.
    const comments = [...(ts.getTrailingCommentRanges(source, unit.pos) ?? []), ...(ts.getLeadingCommentRanges(source, unit.pos) ?? [])];
    const last = comments[comments.length - 1];
    const keep = last ? KEEP.exec(source.slice(last.pos, last.end)) : null;
    if (keep) {
      usedKeeps.add(last.pos);
      if (!keep[1].trim()) errors.push(`${rel}:${file.getLineAndCharacterOfPosition(last.pos).line + 1}: i18n-keep 이유가 비었어`);
      return 'keep';
    }
    const slot = directSlot(unit);
    if (slot?.call) {
      const name = calleeText(file, slot.call);
      if (ts.isCallExpression(slot.call) && recorders.has(name)) return 'record';
      if (Object.prototype.hasOwnProperty.call(slots, name) && slots[name] === slot.index
        && (name !== 'WireError' || ts.isNewExpression(slot.call)) && (name === 'WireError' || ts.isCallExpression(slot.call))) return 'sentence';
      // A listed backend or remote message paired with wire('key') occupies a legacy Korean message slot.
      if (inServer && wireNames.has('wire') && Object.prototype.hasOwnProperty.call(SENTENCE_PAIRS, name)
        && SENTENCE_PAIRS[name].some(([sentence, key]) => {
          const arg = slot.call.arguments[key];
          return sentence === slot.index && arg && ts.isCallExpression(arg) && calleeText(file, arg) === 'wire';
        })) return 'sentence';
    }
    if (slot?.array && slot.index === 1 && slot.array.elements.length === 2) {
      const first = slot.array.elements[0];
      if (ts.isCallExpression(first) && wireNames.has('wire') && calleeText(file, first) === 'wire') return 'sentence';
    }
    if (judge && ((judge.compare && isCompare(unit)) || inTable(unit, judge.tables))) return 'judge';
    return 'none';
  };
  const visit = node => {
    const kind = node.kind;
    if (kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
      || kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle || kind === ts.SyntaxKind.TemplateTail) {
      if (HANGUL.test(node.text)) {
        const unit = kind === ts.SyntaxKind.TemplateHead ? node.parent : kind === ts.SyntaxKind.TemplateMiddle || kind === ts.SyntaxKind.TemplateTail ? node.parent.parent : node;
        if (!decided.has(unit)) decided.set(unit, decide(unit));
        rows.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, text: node.text, category: decided.get(unit) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  for (const found of source.matchAll(/\/\*\s*i18n-keep:/g)) {
    if (!usedKeeps.has(found.index)) errors.push(`${rel}:${file.getLineAndCharacterOfPosition(found.index).line + 1}: 한글 리터럴 바로 앞이 아닌 i18n-keep`);
  }
  return { rows, errors };
}

/** Count remaining Hangul literals by category. Fail with line numbers for unclassified text or invalid keep markers. */
export function reportRemaining() {
  const parts = [];
  const counts = Object.fromEntries(Object.keys(CATEGORIES).map(key => [key, 0]));
  const problems = [];
  let total = 0;
  for (const folder of ['src/renderer', 'src/web', 'src/desktop']) {
    let count = 0;
    for (const path of tsFiles(join(ROOT, folder))) {
      const rel = relative(ROOT, path).split('\\').join('/');
      const { rows, errors } = classifyFile(rel, readFileSync(path, 'utf8'));
      count += rows.length;
      for (const row of rows) {
        counts[row.category]++;
        if (row.category === 'none') problems.push(`${rel}:${row.line}: ${row.text.replace(/\s+/g, ' ').slice(0, 50)}`);
      }
      problems.push(...errors);
    }
    parts.push(`${relative('src', folder)} ${count}`);
    total += count;
  }
  const split = Object.entries(CATEGORIES).map(([key, label]) => `${label} ${counts[key]}`).join(' · ');
  console.log(`다국어 진척: 남은 한글 리터럴 ${total}개 (${parts.join(' · ')}) = ${split}`);
  if (problems.length) fail(problems);
}

// ---- Engine text tables ----

const ENGINE_TEXT_FILES = ['src/shared/engine-text.ts', 'src/shared/engine-text-browser.ts', 'src/shared/engine-text-browser-results.ts', 'src/shared/engine-text-more.ts', 'src/shared/engine-text-service.ts', 'src/backend/delegation/texts.ts'];

/** Check exported { ko?, en?, keep? } entries for missing en counterparts to ko or mismatched object fields or function arity. */
export function checkEngineText() {
  const files = ENGINE_TEXT_FILES.map(name => join(ROOT, name)).filter(existsSync);
  const out = mkdtempSync(join(tmpdir(), 'lair-engine-text-'));
  const errors = [];
  let entries = 0;
  const shape = (ko, en, where) => {
    if (typeof ko === 'function') {
      if (typeof en !== 'function') errors.push(`${where}: en 이 함수가 아님`);
      else if (ko.length !== en.length) errors.push(`${where}: 인자 수 다름(ko ${ko.length}, en ${en.length})`);
      return;
    }
    if (ko && typeof ko === 'object') {
      if (!en || typeof en !== 'object') { errors.push(`${where}: en 이 객체가 아님`); return; }
      for (const key of Object.keys(ko)) if (!(key in en)) errors.push(`${where}.${key}: en 칸 없음`); else shape(ko[key], en[key], `${where}.${key}`);
      for (const key of Object.keys(en)) if (!(key in ko)) errors.push(`${where}.${key}: ko 에 없는 en 칸`);
      return;
    }
    if (typeof en !== typeof ko) errors.push(`${where}: en 형이 다름`);
  };
  try {
    const require = createRequire(import.meta.url);
    buildSync({ entryPoints: files, outdir: out, outbase: ROOT, bundle: true, platform: 'node', format: 'cjs', outExtension: { '.js': '.cjs' }, logLevel: 'silent' });
    for (const file of files) {
      const loaded = require(join(out, relative(ROOT, file).replace(/\.ts$/, '.cjs')));
      for (const [name, table] of Object.entries(loaded)) {
        if (!table || typeof table !== 'object' || Array.isArray(table)) continue;
        for (const [key, entry] of Object.entries(table)) {
          if (!entry || typeof entry !== 'object' || !('ko' in entry || 'en' in entry || 'keep' in entry)) continue;
          entries++;
          const where = `${relative(ROOT, file)} ${name}.${key}`;
          if (entry.ko === undefined) continue;
          if (entry.en === undefined) { errors.push(`${where}: en 값 없음`); continue; }
          shape(entry.ko, entry.en, where);
        }
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  console.log(`엔진 글 항목 ${entries}개 검사`);
  if (errors.length) fail(errors);
}
