// Check rule files, engine rules and personal MCP settings in expanded folder rows.
// Receive dependencies through bindCheckup to avoid circular imports with migrate-view.ts.
// Insert all text through node textContent. Choose verdict messages from backend values.
import type { EngineImportEngine } from '../shared/engine-import.js';
import type {
  CheckupEngineFileState, CheckupEngineRules, CheckupExtKind, CheckupExtLine, CheckupExtVerdict, CheckupExtWhy, CheckupFolderProblem, CheckupMcpLine, CheckupMcpOther, CheckupMemoryMove, CheckupRuleFile, CheckupRuleMove, MigrateCheckupView, MigrateRequest, MigrateRuleView,
} from '../shared/requests/migrate.js';
import { ENGINE_LABELS } from '../shared/contracts.js';
import type { McpImportCandidate, McpSourceKind } from '../shared/mcp-types.js';
import { MCP_SOURCE_TOOLS } from './mcp-import-row.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/migrate.js';
import { closeContextMenuIfDetached, type MenuGroup, type MenuItem } from './context-menu.js';
import { openMcpImport } from './migrate-mcp-import.js';
import { closeMemoryMove, openMemoryMove } from './migrate-memory.js';
import { memoryToolName } from './migrate-memory-list.js';
import { closeRulesMove, openRulesMove, ruleToolName } from './migrate-rules.js';
import { toast } from './modals.js';
import { remoteAccountsOpen } from './remote-secrets.js';
import { messageOf, node } from './util.js';
import { } from './view-only.js';

/** Reuse the settings request for the personal MCP toggle */
export interface McpSwitchRequest { kind: 'set-claude-user-mcp' | 'set-codex-user-mcp'; enabled: boolean }

export interface CheckupHost {
  ask(request: MigrateRequest | McpSwitchRequest): Promise<unknown>;
  scanId(): string;
  /** Discard reads if the search generation changes on navigation or another search */
  epoch(): number;
  copy(text: string): void;
  /** Open MCP and Skills in settings */
  openSkills(): void;
}
let host: CheckupHost | null = null;
export function bindCheckup(next: CheckupHost | null): void { host = next; }

type Status = 'loading' | 'ready' | 'error' | 'gone';
interface Body {
  key: string;
  box: HTMLElement;
  pre: HTMLPreElement;
  note: HTMLElement | null;
  more: HTMLButtonElement | null;
  next: number;
}
interface Entry {
  rowId: string;
  status: Status;
  view: MigrateCheckupView | null;
  reason: string;
  el: HTMLElement;
  sig: string;
  /** Keep only the last overlapping read for a row */
  seq: number;
  rowEls: Map<string, HTMLElement>;
  viewBtns: Map<string, HTMLButtonElement>;
  open: Body | null;
  busy: Set<EngineImportEngine>;
  /** Open MCP import panel with rowEls attachment key and panel box */
  importBox: ImportBox | null;
}
interface ImportBox { key: string; box: HTMLElement | null }
const entries = new Map<string, Entry>();

/** Apply settings toggle restrictions in windows connected to other computers */
export const locked = (): boolean => (window.lair.remote.mode === 'remote' && !remoteAccountsOpen());
const sigNow = (): string => `${uiLanguage()}|${locked() ? 1 : 0}`;

// ---- Rendering ----
function button(label: string): HTMLButtonElement {
  const el = node('button', 'btn sv2-btn is-small is-soft', label);
  el.type = 'button';
  return el;
}

function chip(engine: EngineImportEngine): HTMLElement {
  const el = node('span', 'mg-chip', ENGINE_LABELS[engine]);
  el.dataset.engine = engine;
  return el;
}

function tag(text: string, kind = ''): HTMLElement { return node('span', `mg-tag${kind ? ` ${kind}` : ''}`, text); }

interface RowParts { kind: string; what: string; names?: string; desc: string; chips: HTMLElement[]; tag?: HTMLElement; button: HTMLButtonElement | null; buttons?: HTMLButtonElement[] }
function attEl(parts: RowParts): HTMLElement {
  const el = node('div', 'mg-att');
  const what = node('span', 'mg-att-what');
  what.append(node('span', '', parts.what), ...parts.chips);
  if (parts.names) what.append(node('span', 'mg-att-desc', parts.names));
  if (parts.desc) what.append(node('span', 'mg-att-desc', parts.desc));
  const right = node('span', 'mg-att-right');
  if (parts.tag) right.append(parts.tag);
  const buttons = [...(parts.button ? [parts.button] : []), ...(parts.buttons ?? [])];
  // Group multiple buttons in a row below tags to avoid awkward wrapping
  if (buttons.length > 1) { const group = node('span', 'mg-att-btns'); group.append(...buttons); right.append(group); }
  else if (buttons[0]) right.append(buttons[0]);
  el.append(node('span', 'mg-att-kind', parts.kind), what, right);
  return el;
}

const joinText = (...parts: string[]): string => parts.filter(Boolean).join(' ');

const FILE_TAG = {
  used: { key: 'migrate.check.tag.used', kind: 'is-ok' },
  only: { key: 'migrate.check.tag.only', kind: 'is-ok' },
  shadowed: { key: 'migrate.check.tag.shadowed', kind: '' },
  unknown: { key: 'migrate.check.tag.unknown', kind: '' },
  unread: { key: 'migrate.check.tag.unread', kind: '' },
} as const satisfies Record<CheckupRuleFile['verdict'], { key: string; kind: string }>;

function fileDesc(file: CheckupRuleFile, extraAccounts: EngineImportEngine[]): string {
  const states = (state: CheckupEngineFileState) => file.engines.filter(item => item.state === state);
  let desc: string;
  const defaulted = states('default')[0];
  if (file.problem === 'broken') desc = t('migrate.check.desc.broken');
  else if (file.problem === 'too-large') desc = t('migrate.check.desc.tooLarge');
  else if (defaulted) desc = t('migrate.check.desc.default');
  else if (file.verdict === 'shadowed') desc = t('migrate.check.desc.shadowed');
  else if (file.verdict === 'unknown') desc = t('migrate.check.desc.unknown');
  else if (file.verdict === 'unread') desc = t('migrate.check.desc.unread');
  else if (file.scope === 'user') {
    const extra = file.engines.some(item => (item.state === 'reads' || item.state === 'default') && extraAccounts.includes(item.engine));
    desc = joinText(t('migrate.check.desc.user'), extra ? t('migrate.check.desc.extraAccounts') : '');
  } else if (file.inFolder) desc = t('migrate.check.desc.inFolder');
  else if (file.above) desc = t('migrate.check.desc.above');
  else desc = t('migrate.check.desc.project');
  return file.link && file.problem !== 'broken' ? joinText(desc, t('migrate.check.desc.link')) : desc;
}

function fileRow(entry: Entry, view: MigrateCheckupView, file: CheckupRuleFile): HTMLElement {
  const verdict = FILE_TAG[file.verdict];
  const readers = file.engines.filter(item => item.state === 'reads' || item.state === 'default');
  const viewable = !file.problem;
  const btn = viewable ? button(t('migrate.check.view')) : null;
  const el = attEl({
    kind: file.scope === 'user' ? t('migrate.check.kind.userRule') : t('migrate.check.kind.rule'),
    what: file.display,
    desc: fileDesc(file, view.extraAccounts),
    chips: readers.map(item => chip(item.engine)),
    tag: tag(t(verdict.key), verdict.kind),
    button: btn,
  });
  el.dataset.mgAtt = 'file';
  el.dataset.mgRowId = entry.rowId;
  el.dataset.mgKey = file.key;
  el.dataset.mgPath = file.path;
  entry.rowEls.set(file.key, el);
  if (btn) {
    el.dataset.mgView = '1';
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', () => toggleBody(entry, file.key));
    entry.viewBtns.set(file.key, btn);
  }
  return el;
}

/** Show rule migration only for available candidates. Derive descriptions solely from summary counts */
function rulesRow(entry: Entry, move: CheckupRuleMove): HTMLElement {
  const lockedNow = locked();
  const always = move.tools.reduce((sum, item) => sum + item.always, 0);
  const conditional = move.tools.reduce((sum, item) => sum + item.conditional, 0);
  const names = move.tools.map(item => t('migrate.rules.check.tool', { tool: ruleToolName(item.tool), n: String(item.count) })).join(', ');
  const parts: string[] = [];
  if (conditional > 0) parts.push(t('migrate.rules.check.cond', { a: String(always), c: String(conditional) }));
  if (move.bridge > 0) parts.push(t('migrate.rules.check.bridge'));
  if (move.user > 0) parts.push(t('migrate.rules.check.user', { n: String(move.user) }));
  if (lockedNow) parts.push(t('migrate.rules.check.remote'));
  const btn = lockedNow ? null : button(t('migrate.rules.check.button'));
  const el = attEl({
    kind: t('migrate.check.kind.rule'),
    what: t('migrate.rules.check.title'),
    names,
    desc: joinText(...parts),
    chips: [],
    tag: tag(t('migrate.check.tag.need'), 'is-need'),
    button: btn,
  });
  el.dataset.mgAtt = 'rules';
  el.dataset.mgRowId = entry.rowId;
  el.dataset.mgKey = 'rules';
  entry.rowEls.set(anchorKey('rules', 'rules'), el);
  if (btn) {
    el.dataset.mgRules = '1';
    btn.addEventListener('click', () => toggleRules(entry, el));
  }
  return el;
}

/** Show memory migration for candidates, active memories, unsupported formats (guides) or unreadable files (problems). Describe using summary counts alone */
function memoryRow(entry: Entry, move: CheckupMemoryMove): HTMLElement | null {
  const bare = move.pending <= 0 && move.inUse <= 0;
  if (bare && move.guides.length === 0 && move.problems <= 0) return null;
  const lockedNow = locked();
  const need = move.pending > 0;
  const names = move.tools.filter(item => item.count > 0).map(item => {
    const tool = memoryToolName(item.tool);
    if (item.inUse <= 0) return t('migrate.mem.check.tool', { tool, n: String(item.count) });
    return item.inUse >= item.count
      ? t('migrate.mem.check.toolInUse', { tool, n: String(item.count) })
      : t('migrate.mem.check.toolSome', { tool, n: String(item.count), m: String(item.inUse) });
  }).join(', ');
  const parts: string[] = [];
  // Without candidates show unsupported format guidance as the description without tags
  if (bare) for (const guide of move.guides) parts.push(t('migrate.mem.guide', { tool: memoryToolName(guide.tool) }));
  else if (!need) parts.push(t('migrate.mem.check.allInUse'));
  if (move.problems > 0) parts.push(t('migrate.mem.check.problems', { n: String(move.problems) }));
  if (lockedNow) parts.push(t('migrate.rules.check.remote'));
  const label = need ? t('migrate.rules.check.button') : t('migrate.check.view');
  const btn = lockedNow ? null : button(label);
  const el = attEl({
    kind: t('migrate.mem.check.kind'),
    what: t('migrate.mem.check.title'),
    names,
    desc: joinText(...parts),
    chips: [],
    ...(bare ? {} : { tag: need ? tag(t('migrate.check.tag.need'), 'is-need') : tag(t('migrate.mem.check.tagInUse'), 'is-ok') }),
    button: btn,
  });
  el.dataset.mgAtt = 'memory';
  el.dataset.mgRowId = entry.rowId;
  el.dataset.mgKey = 'memory';
  entry.rowEls.set(anchorKey('memory', 'memory'), el);
  if (btn) {
    el.dataset.mgMemory = need ? 'move' : 'view';
    btn.addEventListener('click', () => toggleMemory(entry, el));
  }
  return el;
}

function engineRow(item: CheckupEngineRules): HTMLElement | null {
  const label = ENGINE_LABELS[item.engine];
  const base = { kind: t('migrate.check.kind.rule'), chips: [] as HTMLElement[], button: null };
  let el: HTMLElement;
  if (item.verdict === 'reads') return null;
  if (item.verdict === 'unread') el = attEl({ ...base, what: t('migrate.check.engine.unread', { engine: label }), desc: t('migrate.check.engine.unreadDesc'), tag: tag(t('migrate.check.tag.need'), 'is-need') });
  else if (item.verdict === 'unknown') el = attEl({ ...base, what: t('migrate.check.engine.unknown', { engine: label }), desc: t('migrate.check.engine.unknownDesc'), tag: tag(t('migrate.check.tag.unknown')) });
  else el = attEl({ ...base, what: t('migrate.check.engine.noneOne', { engine: label }), desc: '', tag: tag(t('migrate.check.tag.none')) });
  el.dataset.mgAtt = 'engine';
  return el;
}

function mcpRow(entry: Entry, view: MigrateCheckupView, line: CheckupMcpLine): HTMLElement {
  const n = String(line.servers ?? 0);
  const extra = view.extraAccounts.includes(line.engine) ? t('migrate.check.mcp.extraAccounts') : '';
  const switchable = (line.engine === 'claude' || line.engine === 'codex') && (line.verdict === 'used' || line.verdict === 'off');
  let what: string;
  let desc: string;
  let mark: HTMLElement;
  if (line.verdict === 'used') {
    what = t('migrate.check.mcp.used', { n });
    // Only Claude gets claude.ai connection and plugin guidance. Codex and OpenCode show configuration file counts only
    desc = joinText(line.engine === 'claude' ? t('migrate.check.mcp.usedDesc') : t('migrate.check.mcp.usedDescPlain'), extra);
    mark = tag(t('migrate.check.tag.used'), 'is-ok');
  } else if (line.verdict === 'off') {
    what = t('migrate.check.mcp.off', { n });
    desc = joinText(t('migrate.check.mcp.offDesc'), extra);
    mark = tag(t('migrate.check.tag.need'), 'is-need');
  } else if (line.verdict === 'none') {
    what = t('migrate.check.mcp.none');
    desc = joinText(line.engine === 'claude' ? t('migrate.check.mcp.noneDesc') : '', extra);
    mark = tag(t('migrate.check.tag.none'));
  } else if (line.verdict === 'unknown') {
    what = t('migrate.check.mcp.unknown');
    desc = '';
    mark = tag(t('migrate.check.tag.unknown'));
  } else {
    what = t('migrate.check.mcp.appOnly');
    desc = t('migrate.check.mcp.appOnlyDesc');
    mark = tag(t('migrate.check.tag.info'));
  }
  // Offer import for disabled rows, additional accounts without personal MCP propagation and app-list-only rows
  const importable = line.verdict === 'off' || line.verdict === 'app-only' || (line.verdict === 'used' && view.extraAccounts.includes(line.engine));
  const lockedNow = locked();
  if ((switchable || importable) && lockedNow) desc = joinText(desc, t('migrate.check.mcp.remote'));
  const switchBtn = switchable && !lockedNow ? button(line.verdict === 'used' ? t('migrate.check.mcp.disable') : t('migrate.check.mcp.enable')) : null;
  const importBtn = importable && !lockedNow ? button(t('migrate.check.mcp.import')) : null;
  const el = attEl({
    kind: t('migrate.check.kind.mcp'), what, desc, chips: [chip(line.engine)], tag: mark,
    button: switchBtn ?? importBtn, ...(switchBtn && importBtn ? { buttons: [importBtn] } : {}),
  });
  el.dataset.mgAtt = 'mcp';
  el.dataset.mgRowId = entry.rowId;
  el.dataset.mgKey = line.engine;
  el.dataset.mgEngine = line.engine;
  entry.rowEls.set(anchorKey('mcp', line.engine), el);
  if (switchBtn) {
    const enable = line.verdict === 'off';
    el.dataset.mgMcp = line.engine;
    el.dataset.mgSwitch = enable ? 'on' : 'off';
    switchBtn.dataset.mgMcpBtn = line.engine;
    switchBtn.disabled = entry.busy.has(line.engine);
    switchBtn.addEventListener('click', () => void setMcp(entry, line.engine, enable));
  }
  if (importBtn) {
    el.dataset.mgImport = '1';
    importBtn.addEventListener('click', () => toggleImport(entry, el, engineFirst(line.engine)));
  }
  return el;
}

/** Key locating the open panel's parent row */
const anchorKey = (att: string, key: string): string => `${att}:${key}`;

/** Sources read by the clicked row's engine. Grok reads none */
function engineFirst(engine: EngineImportEngine): (candidate: McpImportCandidate) => boolean {
  return candidate => {
    const kind = candidate.source.kind;
    if (engine === 'claude') return kind === 'claude-user' || kind === 'claude-project';
    if (engine === 'codex') return kind === 'codex-user';
    return false;
  };
}

/** Candidates matching the selected external tool file's source type and path */
function fileFirst(sourceKind: McpSourceKind, path: string): (candidate: McpImportCandidate) => boolean {
  return candidate => candidate.source.kind === sourceKind && candidate.source.path === path;
}

function mcpOtherRow(entry: Entry, line: CheckupMcpOther): HTMLElement {
  const problem = line.problem;
  const all = !problem && line.count > 0 && line.imported >= line.count;
  const more = line.count > line.names.length ? t('migrate.check.ext.namesMore', { n: String(line.count - line.names.length) }) : '';
  const lockedNow = locked();
  const parts: string[] = [];
  if (problem) parts.push(t(EXT_PROBLEM[problem]));
  else {
    // Skip import prompts for fully imported files
    // Lair OpenCode conversations read OpenCode files directly, requiring different guidance from other tools
    const own = line.sourceKind === 'opencode-user' || line.sourceKind === 'opencode-project';
    if (!all) parts.push(t(own ? 'migrate.check.mcpOther.descOwn' : 'migrate.check.mcpOther.desc', { tool: MCP_SOURCE_TOOLS[line.sourceKind] }));
    if (line.imported > 0) parts.push(t('migrate.check.mcpOther.imported', { n: String(line.imported) }));
    if (lockedNow && !all) parts.push(t('migrate.check.mcp.remote'));
  }
  const btn = !lockedNow && !problem && !all ? button(t('migrate.check.mcp.import')) : null;
  const el = attEl({
    kind: problem ? t('migrate.check.kind.mcp') : t('migrate.check.mcpOther.kind', { n: String(line.count) }),
    what: line.display,
    names: problem ? '' : joinText(line.names.join(', '), more),
    desc: joinText(...parts),
    chips: [],
    tag: problem ? tag(t('migrate.check.tag.unknown')) : all ? tag(t('migrate.check.tag.imported'), 'is-ok') : tag(t('migrate.check.tag.info')),
    button: btn,
  });
  el.dataset.mgAtt = 'mcp-other';
  el.dataset.mgRowId = entry.rowId;
  el.dataset.mgKey = line.key;
  el.dataset.mgPath = line.path;
  el.dataset.mgSource = line.sourceKind;
  entry.rowEls.set(anchorKey('mcp-other', line.key), el);
  if (btn) {
    el.dataset.mgImport = '1';
    btn.addEventListener('click', () => toggleImport(entry, el, fileFirst(line.sourceKind, line.path)));
  }
  return el;
}

const EXT_TAG = {
  used: { key: 'migrate.check.tag.used', kind: 'is-ok' },
  only: { key: 'migrate.check.tag.only', kind: 'is-ok' },
  off: { key: 'migrate.check.tag.off', kind: '' },
  unknown: { key: 'migrate.check.tag.unknown', kind: '' },
  unread: { key: 'migrate.check.tag.unread', kind: '' },
} as const satisfies Record<CheckupExtVerdict, { key: string; kind: string }>;

const EXT_NAME = {
  skill: 'migrate.check.ext.name.skill',
  command: 'migrate.check.ext.name.command',
  agent: 'migrate.check.ext.name.agent',
  hook: 'migrate.check.ext.name.hook',
} as const satisfies Record<CheckupExtKind, string>;

const EXT_PROBLEM = {
  unreadable: 'migrate.check.ext.problem.unreadable',
  sensitive: 'migrate.check.ext.problem.sensitive',
} as const satisfies Record<NonNullable<CheckupExtLine['problem']>, string>;

const EXT_WHY = [
  ['trust', 'migrate.check.ext.why.trust'],
  ['app-home', 'migrate.check.ext.why.appHome'],
  ['legacy', 'migrate.check.ext.why.legacy'],
  ['settings', 'migrate.check.ext.why.settings'],
  ['parent', 'migrate.check.ext.why.parent'],
  ['app-off', 'migrate.check.ext.why.appOff'],
] as const satisfies ReadonlyArray<readonly [CheckupExtWhy, string]>;

const engineNames = (engines: EngineImportEngine[]): string => engines.map(engine => ENGINE_LABELS[engine]).join(', ');

function extKindText(line: CheckupExtLine): string {
  const name = t(EXT_NAME[line.kind]);
  if (line.problem) return name;
  return t(line.countMore ? 'migrate.check.ext.kind.countMore' : 'migrate.check.ext.kind.count', { name, n: String(line.count) });
}

/** Show leading names and append remaining count except for hook events whose counts differ from name counts */
function extNames(line: CheckupExtLine): string {
  if (!line.names.length) return '';
  const more = line.kind !== 'hook' && line.count > line.names.length ? t('migrate.check.ext.namesMore', { n: String(line.count - line.names.length) }) : '';
  return joinText(line.names.join(', '), more);
}

function extDesc(line: CheckupExtLine, extra: boolean, register: boolean): string {
  const readers = line.engines.filter(item => item.state === 'reads').map(item => item.engine);
  const parts: string[] = [];
  if (line.problem) parts.push(t(EXT_PROBLEM[line.problem]));
  if (line.kind === 'hook') {
    parts.push(t('migrate.check.ext.hook.noMove'));
    if (readers.length) parts.push(t('migrate.check.ext.hook.runs', { engines: engineNames(readers) }));
    if (line.verdict === 'off') parts.push(t('migrate.check.ext.hook.off'));
  } else if (line.kind === 'skill') {
    if (line.scope === 'user' && readers.length) parts.push(t('migrate.check.ext.skill.defaultAccount'));
  }
  for (const [why, key] of EXT_WHY) {
    const named = line.engines.filter(item => item.why === why).map(item => item.engine);
    if (named.length) parts.push(t(key, { engines: engineNames(named) }));
  }
  if (extra) parts.push(t('migrate.check.ext.extraAccounts'));
  if (register) parts.push(t('migrate.check.ext.skill.register'));
  return joinText(...parts);
}

function extRow(entry: Entry, view: MigrateCheckupView, line: CheckupExtLine): HTMLElement {
  const readers = line.engines.filter(item => item.state === 'reads');
  const extra = line.accountBound !== undefined
    && view.extraAccounts.includes(line.accountBound)
    && line.engines.some(item => item.engine === line.accountBound && item.state !== 'unread');
  const register = line.kind === 'skill' && (extra || line.engines.some(item => (item.engine === 'claude' || item.engine === 'codex') && item.state === 'unread'));
  const verdict = line.verdict === 'unread' && line.kind === 'hook' ? { key: 'migrate.check.tag.noMove', kind: '' } as const : EXT_TAG[line.verdict];
  const btn = register && !locked() ? button(t('migrate.check.ext.skill.open')) : null;
  const el = attEl({
    kind: extKindText(line),
    what: line.display,
    names: extNames(line),
    desc: extDesc(line, extra, register),
    chips: readers.map(item => chip(item.engine)),
    tag: tag(t(verdict.key), verdict.kind),
    button: btn,
  });
  el.dataset.mgAtt = 'ext';
  el.dataset.mgRowId = entry.rowId;
  el.dataset.mgKey = line.key;
  el.dataset.mgPath = line.path;
  if (btn) {
    el.dataset.mgSkills = '1';
    btn.addEventListener('click', () => host?.openSkills());
  }
  return el;
}

const FOLDER_PROBLEM = {
  missing: 'migrate.check.folder.missing',
  unreadable: 'migrate.check.folder.unreadable',
  sensitive: 'migrate.check.folder.sensitive',
} as const satisfies Record<CheckupFolderProblem, string>;

function readyRows(entry: Entry, view: MigrateCheckupView): HTMLElement[] {
  if (view.folderProblem) return [node('p', 'mg-line', t(FOLDER_PROBLEM[view.folderProblem]))];
  const rows: HTMLElement[] = view.files.map(file => fileRow(entry, view, file));
  if (view.filesMore > 0) rows.push(node('p', 'mg-line', t('migrate.check.filesMore', { n: String(view.filesMore) })));
  // Older responses may omit rulesMove
  if (view.rulesMove) rows.push(rulesRow(entry, view.rulesMove));
  // Place memory migration below rule migration. Older responses may omit memoryMove
  const memory = view.memoryMove ? memoryRow(entry, view.memoryMove) : null;
  if (memory) rows.push(memory);
  const allNone = view.engines.length > 0 && view.engines.every(item => item.verdict === 'none') && !view.files.some(file => file.scope === 'project');
  if (allNone) {
    const el = attEl({ kind: t('migrate.check.kind.rule'), what: t('migrate.check.engine.none'), desc: '', chips: [], tag: tag(t('migrate.check.tag.none')), button: null });
    el.dataset.mgAtt = 'engine';
    rows.push(el);
  } else {
    for (const item of view.engines) {
      const el = engineRow(item);
      if (el) rows.push(el);
    }
  }
  for (const line of view.mcp) rows.push(mcpRow(entry, view, line));
  // Older responses may omit mcpOther
  for (const line of (view.mcpOther as CheckupMcpOther[] | undefined) ?? []) rows.push(mcpOtherRow(entry, line));
  for (const line of view.extras) rows.push(extRow(entry, view, line));
  if (!view.extras.length) {
    const el = attEl({ kind: t('migrate.check.ext.kind.other'), what: t('migrate.check.ext.none'), desc: '', chips: [], tag: tag(t('migrate.check.tag.none')), button: null });
    el.dataset.mgAtt = 'engine';
    rows.push(el);
  }
  if (view.extrasMore > 0) rows.push(node('p', 'mg-line', t('migrate.check.ext.more', { n: String(view.extrasMore) })));
  rows.push(node('p', 'mg-line', t('migrate.check.ext.note')));
  return rows;
}

/** Refill one cell. Close open content even for the same key. Keep the import panel open and reattach after the same row. */
function fill(entry: Entry): void {
  entry.sig = sigNow();
  entry.open = null;
  entry.rowEls.clear();
  entry.viewBtns.clear();
  let rows: HTMLElement[];
  if (entry.status === 'loading') rows = [node('p', 'mg-line', t('migrate.check.loading'))];
  else if (entry.status === 'gone') rows = [node('p', 'mg-line', t('migrate.status.gone'))];
  else if (entry.status === 'error' || !entry.view) rows = [node('p', 'mg-line is-fail', t('migrate.check.error', { reason: entry.reason }))];
  else rows = readyRows(entry, entry.view);
  entry.el.replaceChildren(...rows);
  const panel = entry.importBox;
  if (panel?.box) {
    const anchor = entry.rowEls.get(panel.key);
    if (anchor) anchor.after(panel.box);
    else entry.el.append(panel.box);
  }
  closeContextMenuIfDetached('.mg-att');
}

// ---- Reading checks ----
const current = (entry: Entry, mine: number): boolean => !!host && mine === host.epoch() && entries.get(entry.rowId) === entry;

async function load(entry: Entry): Promise<void> {
  const h = host;
  if (!h) return;
  const mine = h.epoch();
  const id = h.scanId();
  const seq = ++entry.seq;
  if (!entry.view) { entry.status = 'loading'; fill(entry); }
  try {
    if (!id) throw new Error('scan');
    const view = await h.ask({ kind: 'migrate-work-checkup', id, rowId: entry.rowId }) as MigrateCheckupView;
    if (!current(entry, mine) || seq !== entry.seq) return;
    entry.view = view.gone ? null : view;
    entry.status = view.gone ? 'gone' : 'ready';
  } catch (reason) {
    if (!current(entry, mine) || seq !== entry.seq) return;
    entry.view = null;
    entry.status = id ? 'error' : 'gone';
    entry.reason = messageOf(reason);
  }
  fill(entry);
}

/** Create the row's cell and start reading on first call. */
export function checkupEl(rowId: string): HTMLElement {
  let entry = entries.get(rowId);
  if (!entry) {
    entry = { rowId, status: 'loading', view: null, reason: '', el: node('div', 'mg-checkup'), sig: '', seq: 0, rowEls: new Map(), viewBtns: new Map(), open: null, busy: new Set(), importBox: null };
    entries.set(rowId, entry);
    fill(entry);
    void load(entry);
  }
  return entry.el;
}

/** Refresh checks on expansion while retaining existing content during loading. */
export function reloadCheckup(rowId: string): void {
  const entry = entries.get(rowId);
  if (entry) void load(entry);
}

/** On returning to the working tab after restoring from history, refresh only mounted check cells. */
export function reloadVisibleCheckups(): void {
  for (const entry of entries.values()) if (entry.el.isConnected) void load(entry);
}

/** Refill text only when UI language or lock state changes. */
export function syncCheckupText(rowId: string): void {
  const entry = entries.get(rowId);
  if (entry && entry.sig !== sigNow()) {
    // Close panels because text uses the opening language and locked windows cannot import
    closeImport(entry);
    fill(entry);
  }
}

export function resetCheckup(): void {
  // Dispose of the open rules panel's diff editor
  for (const entry of entries.values()) closeImport(entry);
  entries.clear();
}

// ---- Personal MCP toggle ----
function syncBusy(entry: Entry): void {
  for (const btn of Array.from(entry.el.querySelectorAll<HTMLButtonElement>('[data-mg-mcp-btn]'))) {
    const disabled = entry.busy.has(btn.dataset.mgMcpBtn as EngineImportEngine);
    if (btn.disabled !== disabled) btn.disabled = disabled;
  }
}

async function setMcp(entry: Entry, engine: EngineImportEngine, enabled: boolean): Promise<void> {
  const h = host;
  if (!h || locked() || entry.busy.has(engine)) return;
  if (engine !== 'claude' && engine !== 'codex') return;
  const mine = h.epoch();
  entry.busy.add(engine);
  syncBusy(entry);
  let failed = false;
  try {
    await h.ask({ kind: engine === 'codex' ? 'set-codex-user-mcp' : 'set-claude-user-mcp', enabled });
  } catch (reason) {
    failed = true;
    toast(messageOf(reason), 4000);
  }
  entry.busy.delete(engine);
  if (!current(entry, mine)) return;
  if (failed) { syncBusy(entry); return; }
  reloadAttached(entry);
}

/** Toggle and import affect all rows, so refresh all mounted expanded cells */
function reloadAttached(entry: Entry): void {
  for (const other of Array.from(entries.values())) {
    if (other === entry || other.el.isConnected) void load(other);
  }
}

// ---- MCP import panel ----
function closeImport(entry: Entry): void {
  const panel = entry.importBox;
  if (!panel) return;
  entry.importBox = null;
  closeRulesMove(panel.box);
  closeMemoryMove(panel.box);
  panel.box?.remove();
}

/** Toggle rule migration closed for the same row. Otherwise close any other panel and open after this row */
function toggleRules(entry: Entry, anchorEl: HTMLElement): void {
  const h = host;
  if (!h || locked() || !anchorEl.isConnected) return;
  const key = anchorKey(anchorEl.dataset.mgAtt ?? '', anchorEl.dataset.mgKey ?? '');
  const same = entry.importBox?.key === key;
  closeImport(entry);
  if (same) return;
  closeBody(entry);
  const mine = h.epoch();
  const panel: ImportBox = { key, box: null };
  entry.importBox = panel;
  panel.box = openRulesMove({
    rowId: entry.rowId,
    ask: request => h.ask(request),
    scanId: () => h.scanId(),
    epoch: () => h.epoch(),
    stale: seen => seen !== h.epoch() || mine !== h.epoch() || entries.get(entry.rowId) !== entry || entry.importBox !== panel,
    onApplied: () => reloadAttached(entry),
    onClose: () => { if (entry.importBox === panel) closeImport(entry); },
  });
  anchorEl.after(panel.box);
}

/** Like rules, close memory migration on the same row or replace another panel after this row */
function toggleMemory(entry: Entry, anchorEl: HTMLElement): void {
  const h = host;
  if (!h || locked() || !anchorEl.isConnected) return;
  const key = anchorKey(anchorEl.dataset.mgAtt ?? '', anchorEl.dataset.mgKey ?? '');
  const same = entry.importBox?.key === key;
  closeImport(entry);
  if (same) return;
  closeBody(entry);
  const mine = h.epoch();
  const panel: ImportBox = { key, box: null };
  entry.importBox = panel;
  const problems = entry.view?.memoryMove?.problems;
  panel.box = openMemoryMove({
    rowId: entry.rowId,
    ask: request => h.ask(request),
    scanId: () => h.scanId(),
    epoch: () => h.epoch(),
    stale: seen => seen !== h.epoch() || mine !== h.epoch() || entries.get(entry.rowId) !== entry || entry.importBox !== panel,
    ...(problems ? { problems } : {}),
    onApplied: () => reloadAttached(entry),
    onClose: () => { if (entry.importBox === panel) closeImport(entry); },
  });
  anchorEl.after(panel.box);
}

/** Close if open. Otherwise close rule contents before opening the panel after the clicked row */
function toggleImport(entry: Entry, anchorEl: HTMLElement, first: (candidate: McpImportCandidate) => boolean): void {
  const h = host;
  if (!h || locked() || !anchorEl.isConnected) return;
  if (entry.importBox) { closeImport(entry); return; }
  closeBody(entry);
  const mine = h.epoch();
  const panel: ImportBox = { key: anchorKey(anchorEl.dataset.mgAtt ?? '', anchorEl.dataset.mgKey ?? ''), box: null };
  entry.importBox = panel;
  panel.box = openMcpImport({
    rowId: entry.rowId,
    anchor: anchorEl,
    first,
    ask: request => h.ask(request),
    scanId: () => h.scanId(),
    epoch: () => h.epoch(),
    stale: seen => seen !== h.epoch() || mine !== h.epoch() || entries.get(entry.rowId) !== entry || entry.importBox !== panel,
    openSkills: () => h.openSkills(),
    onImported: () => reloadAttached(entry),
    onClose: () => { if (entry.importBox === panel) closeImport(entry); },
  });
  anchorEl.after(panel.box);
}

// ---- Rule contents ----
function closeBody(entry: Entry): void {
  const body = entry.open;
  if (!body) return;
  entry.open = null;
  body.box.remove();
  const btn = entry.viewBtns.get(body.key);
  if (btn) { btn.textContent = t('migrate.check.view'); btn.setAttribute('aria-expanded', 'false'); }
}

function setNote(body: Body, text: string, fail = false): void {
  body.note?.remove();
  body.note = text ? node('p', `mg-line${fail ? ' is-fail' : ''}`, text) : null;
  if (body.note) body.box.insertBefore(body.note, body.more);
}

const REFUSED = {
  missing: 'migrate.check.rule.missing',
  sensitive: 'migrate.check.rule.sensitive',
  'too-large': 'migrate.check.rule.tooLarge',
  'not-text': 'migrate.check.rule.notText',
} as const satisfies Record<NonNullable<MigrateRuleView['refused']>, string>;

async function readChunk(entry: Entry, body: Body, offset: number): Promise<void> {
  const h = host;
  if (!h) return;
  const mine = h.epoch();
  const id = h.scanId();
  if (body.more) body.more.disabled = true;
  if (!offset) setNote(body, t('migrate.check.rule.loading'));
  const stale = (): boolean => !current(entry, mine) || entry.open !== body;
  let view: MigrateRuleView;
  try {
    if (!id) throw new Error('scan');
    view = await h.ask({ kind: 'migrate-work-rule', id, rowId: entry.rowId, key: body.key, ...(offset ? { offset } : {}) }) as MigrateRuleView;
  } catch (reason) {
    if (stale()) return;
    setNote(body, t('migrate.check.rule.error', { reason: messageOf(reason) }), true);
    if (body.more) body.more.disabled = false;
    return;
  }
  if (stale()) return;
  if (view.gone) { setNote(body, t('migrate.status.gone')); body.more?.remove(); body.more = null; return; }
  if (view.refused) { setNote(body, t(REFUSED[view.refused])); body.more?.remove(); body.more = null; return; }
  setNote(body, '');
  if (view.text) { body.pre.append(view.text); body.pre.hidden = false; }
  body.next = view.nextOffset;
  if (view.more) {
    if (!body.more) {
      const more = button(t('migrate.check.more'));
      more.addEventListener('click', () => void readChunk(entry, body, body.next));
      body.more = more;
      body.box.append(more);
    }
    body.more.disabled = false;
  } else if (body.more) { body.more.remove(); body.more = null; }
}

function toggleBody(entry: Entry, key: string): void {
  const rowEl = entry.rowEls.get(key);
  if (!rowEl || !rowEl.isConnected) return;
  if (entry.open?.key === key) { closeBody(entry); return; }
  closeBody(entry);
  closeImport(entry);
  const pre = node('pre', 'mg-rule-body');
  pre.hidden = true;
  const box = node('div', 'mg-rule-box');
  box.append(pre);
  const body: Body = { key, box, pre, note: null, more: null, next: 0 };
  rowEl.after(box);
  entry.open = body;
  const btn = entry.viewBtns.get(key);
  if (btn) { btn.textContent = t('migrate.check.fold'); btn.setAttribute('aria-expanded', 'true'); }
  void readChunk(entry, body, 0);
}

// ---- Context menus read only row attributes synchronously without IPC ----
export function checkupMenu(element: HTMLElement): MenuGroup[] | null {
  const entry = entries.get(element.dataset.mgRowId ?? '');
  if (!entry) return null;
  const items: MenuItem[] = [];
  if (element.dataset.mgAtt === 'file') {
    const key = element.dataset.mgKey ?? '';
    const path = element.dataset.mgPath;
    const h = host;
    if (element.dataset.mgView) items.push({ label: t('migrate.check.view'), run: () => toggleBody(entry, key) });
    if (path && h) items.push({ label: t('migrate.menu.copyPath'), icon: 'copy', run: () => h.copy(path) });
  } else if (element.dataset.mgAtt === 'ext') {
    const path = element.dataset.mgPath;
    const h = host;
    if (path && h) items.push({ label: t('migrate.menu.copyPath'), icon: 'copy', run: () => h.copy(path) });
    if (element.dataset.mgSkills && h) items.push({ label: t('migrate.check.ext.skill.open'), run: () => h.openSkills() });
  } else if (element.dataset.mgAtt === 'mcp') {
    const engine = element.dataset.mgMcp;
    const to = element.dataset.mgSwitch;
    if ((engine === 'claude' || engine === 'codex') && to) {
      const enable = to === 'on';
      items.push({ label: enable ? t('migrate.check.mcp.enable') : t('migrate.check.mcp.disable'), run: () => void setMcp(entry, engine, enable) });
    }
    const rowEngine = element.dataset.mgEngine as EngineImportEngine | undefined;
    if (element.dataset.mgImport && rowEngine) items.push({ label: t('migrate.check.mcp.import'), run: () => toggleImport(entry, element, engineFirst(rowEngine)) });
  } else if (element.dataset.mgAtt === 'rules') {
    if (element.dataset.mgRules) items.push({ label: t('migrate.rules.check.button'), run: () => toggleRules(entry, element) });
  } else if (element.dataset.mgAtt === 'memory') {
    const mode = element.dataset.mgMemory;
    if (mode) items.push({ label: mode === 'move' ? t('migrate.rules.check.button') : t('migrate.check.view'), run: () => toggleMemory(entry, element) });
  } else if (element.dataset.mgAtt === 'mcp-other') {
    const path = element.dataset.mgPath;
    const source = element.dataset.mgSource as McpSourceKind | undefined;
    const h = host;
    if (element.dataset.mgImport && source && path) items.push({ label: t('migrate.check.mcp.import'), run: () => toggleImport(entry, element, fileFirst(source, path)) });
    if (path && h) items.push({ label: t('migrate.menu.copyPath'), icon: 'copy', run: () => h.copy(path) });
  }
  return items.length ? [items] : null;
}
