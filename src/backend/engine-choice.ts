// Selected engine and login shell directories to prepend to its child process PATH.
import type { EngineId, EngineLocateView } from '../shared/contracts';
import { wire, type WireText } from '../shared/i18n/wire';

/** Installation source. env means an environment override and setting means a path saved through the UI. */
export type EngineChoiceSource = 'env' | 'setting' | 'standalone' | 'npm' | 'other';

export interface EngineChoice {
  binary?: string;
  detail: string;
  /** Localization key and arguments for detail, only when the specified path is unusable. */
  detailI18n?: WireText;
  /** An explicit path is unusable. Hide the install button. */
  explicitUnusable: boolean;
  /** Only a shim is present, so installation is uncertain. Hide the install button. */
  hideInstall: boolean;
  searched: string;
  /** Key and arguments for each part of searched. */
  searchedI18n?: WireText[];
  lines: string[];
  reveal?: boolean;
  /** Login shell PATH directories or additional directories to prepend for interpreter lookup. */
  shellFolders?: string[];
  source?: EngineChoiceSource;
  /** Original path from the environment or saved setting, even if selection failed. */
  chosenPath?: string;
  codexEnv?: Record<string, string>;
}

const choices = new Map<EngineId, EngineChoice>();
/** Keep interpreter PATH additions separate from shellFolders in search results. Clear only explicitly. */
const prefixes = new Map<EngineId, string[]>();

export function rememberEngineChoice(engine: EngineId, choice: EngineChoice): void {
  choices.set(engine, choice);
  // Preserve previous interpreter PATH additions even if a new search returns no shell directories.
  if (choice.shellFolders) rememberInterpreterPrefix(engine, choice.shellFolders);
}

/** Login shell directories added when the executable was found but its interpreter was missing. Survive search result replacement. */
export function rememberInterpreterPrefix(engine: EngineId, folders: string[]): void {
  if (folders.length) prefixes.set(engine, folders.slice());
}

export function engineChoice(engine: EngineId): EngineChoice | undefined {
  return choices.get(engine);
}

export function engineShellPrefix(engine: EngineId): string[] {
  return prefixes.get(engine) ?? [];
}

export function locateView(choice: EngineChoice | undefined): EngineLocateView | undefined {
  if (!choice) return undefined;
  const wires = (choice.lines as LocateLines)[lineWires];
  return {
    searched: choice.searched,
    ...(choice.searchedI18n ? { searchedI18n: choice.searchedI18n } : {}),
    lines: choice.lines,
    ...(wires && wires.length === choice.lines.length ? { linesI18n: wires } : {}),
    ...(choice.explicitUnusable ? { explicitUnusable: true } : {}),
    ...(choice.hideInstall ? { hideInstall: true } : {}),
    ...(choice.reveal ? { reveal: true } : {}),
  };
}

/** Clear only the selection when rechecking or starting installation. Clear the shell PATH cache separately. */
export function clearEngineChoices(): void {
  choices.clear();
  prefixes.clear();
}

export function forgetEngineChoice(engine: EngineId): void {
  choices.delete(engine);
  prefixes.delete(engine);
}

/** Verdict code for one engine binary candidate. Use this code for decisions and LOCATE_LABEL text only for diagnostics. */
export type LocateResult = 'missing' | 'not-exe' | 'broken-link' | 'shim' | 'no-exec' | 'found';

/** Verdict text for diagnostics. */
export const LOCATE_LABEL: Record<LocateResult, string> = { missing: '없음', 'not-exe': '확장자 아님', 'broken-link': '링크 끊김', shim: '셈만', 'no-exec': '실행 권한 없음', found: '찾음' };

/** Store keys and arguments at matching indices for each diagnostic array. locateView retrieves them using the original array. */
const lineWires = Symbol('lineWires');
type LocateLines = string[] & { [lineWires]?: WireText[] };

function attachLineWires(lines: string[], wires: WireText[]): void {
  Object.defineProperty(lines, lineWires, { value: wires, enumerable: false });
}

function resultLine(path: string, result: LocateResult): string {
  return `${path} — ${LOCATE_LABEL[result]}`;
}

function resultWire(path: string, result: LocateResult): WireText {
  switch (result) {
    case 'missing': return wire('wireSetup.locate.line.missing', { path });
    case 'not-exe': return wire('wireSetup.locate.line.notExe', { path });
    case 'broken-link': return wire('wireSetup.locate.line.brokenLink', { path });
    case 'shim': return wire('wireSetup.locate.line.shim', { path });
    case 'no-exec': return wire('wireSetup.locate.line.noExec', { path });
    case 'found': return wire('wireSetup.locate.line.found', { path });
  }
}

/** Create one entry per array for a single predetermined candidate. */
export function singleLocateResult(path: string, result: LocateResult): string[] {
  const lines = [resultLine(path, result)];
  attachLineWires(lines, [resultWire(path, result)]);
  return lines;
}

const LOCATE_LINE_LIMIT = 40;

/** After 40 lines, finish with a notice before building any more candidate messages or arguments. */
function nextLineWires(lines: LocateLines): WireText[] | undefined {
  if (lines.length > LOCATE_LINE_LIMIT) return;
  let wires = lines[lineWires];
  if (!wires) {
    wires = [];
    attachLineWires(lines, wires);
  }
  if (lines.length === LOCATE_LINE_LIMIT) {
    lines.push('후보가 더 있어 여기까지만 적었어.');
    wires.push(wire('wireSetup.locate.line.more'));
    return;
  }
  return wires;
}

/** Append the diagnostic message and its key and arguments at matching indices. */
export function pushLocateLine(lines: string[], line: string, text: WireText): void {
  const wires = nextLineWires(lines);
  if (!wires) return;
  lines.push(line);
  wires.push(text);
}

/** Append a diagnostic for a candidate path and verdict. */
export function pushLocateResult(lines: string[], path: string, result: LocateResult): void {
  const wires = nextLineWires(lines);
  if (!wires) return;
  lines.push(resultLine(path, result));
  wires.push(resultWire(path, result));
}

/** npm launcher failure to find node. Exclude ENOENT for a missing executable itself. */
export function interpreterMissing(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /node: not found|env: node|spawn node ENOENT|No such file or directory:[^\n]*\bnode\b|cannot find node|'node' is not recognized|node 를 찾을 수 없/i.test(text);
}
