import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Identify commands that require confirmation.
 * Only visible command text is checked. Commands hidden in eval, base64 or scripts escape detection. This prevents accidents and provides no security boundary.
 * Tokenize character by character to avoid regex backtracking.
 */
export type ConfirmKind = 'install' | 'force-quit';

const MAX_COMMAND = 65536;
const MAX_DEPTH = 2;
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'nohup', 'time']);
/** sudo, doas and env options with separate arguments. Skip the next word too. */
const WRAPPER_VALUE_FLAGS = new Set(['-u', '-g', '-h', '-p', '-c', '-d', '-r', '-t', '-U', '-C', '-D', '-R', '-T']);
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'fish']);
const PACKAGE_MANAGERS = new Set(['apt', 'apt-get', 'dnf', 'yum', 'zypper', 'apk', 'snap', 'flatpak']);

/** Characters escaped by an unquoted backslash. Preserve other backslashes literally for Windows paths. */
const ESCAPABLE_OUTSIDE = ' \t\'"\\$`\n';
/** Characters escaped by a backslash inside double quotes. */
const ESCAPABLE_IN_DOUBLE = '"\\$`\n';

/** A # starts a comment at the start of input or immediately after whitespace or a separator. */
function startsComment(text: string, index: number): boolean {
  if (index === 0) return true;
  return ' \t\n\r;&|()'.includes(text[index - 1]!);
}

/** Split on unquoted shell separators (; & | newline parentheses and backticks). Drop unquoted comments from # to end of line. */
function splitSegments(text: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      current += char;
      if (char === '\\' && quote === '"' && index + 1 < text.length && ESCAPABLE_IN_DOUBLE.includes(text[index + 1]!)) { current += text[++index]!; continue; }
      if (char === quote) quote = '';
      continue;
    }
    if (char === '\\' && index + 1 < text.length && ESCAPABLE_OUTSIDE.includes(text[index + 1]!)) { current += char + text[++index]!; continue; }
    if (char === '\'' || char === '"') { quote = char; current += char; continue; }
    if (char === '#' && startsComment(text, index)) {
      while (index + 1 < text.length && text[index + 1] !== '\n' && text[index + 1] !== '\r') index++;
      continue;
    }
    if (';&|\n\r()`'.includes(char)) { segments.push(current); current = ''; continue; }
    current += char;
  }
  segments.push(current);
  return segments;
}

const MAX_NESTING = 32;

/** Find the matching ) in $( … ) or return the end of input. Skip quoted text, nested substitutions inside double quotes and escapes. */
function substitutionEnd(text: string, from: number, nesting: number): number {
  if (nesting > MAX_NESTING) return text.length;
  let depth = 1;
  for (let end = from; end < text.length; end++) {
    const c = text[end]!;
    if (c === '\\') { end++; continue; }
    if (c === '\'') {
      const close = text.indexOf('\'', end + 1);
      if (close < 0) return text.length;
      end = close;
      continue;
    }
    if (c === '"') {
      for (end++; end < text.length && text[end] !== '"'; end++) {
        if (text[end] === '\\') end++;
        else if (text[end] === '$' && text[end + 1] === '(') end = substitutionEnd(text, end + 2, nesting + 1);
      }
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return end;
  }
  return text.length;
}

/** Extract $( … ) and backtick bodies inside double quotes. The shell skips substitution inside single quotes. */
function doubleQuotedSubstitutions(text: string): string[] {
  const bodies: string[] = [];
  let quote = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote === '\'') { if (char === '\'') quote = ''; continue; }
    if (char === '\\' && index + 1 < text.length) {
      const next = text[index + 1]!;
      if (quote === '"' ? ESCAPABLE_IN_DOUBLE.includes(next) : ESCAPABLE_OUTSIDE.includes(next)) index++;
      continue;
    }
    if (!quote) {
      if (char === '\'' || char === '"') quote = char;
      else if (char === '#' && startsComment(text, index)) {
        while (index + 1 < text.length && text[index + 1] !== '\n' && text[index + 1] !== '\r') index++;
      }
      continue;
    }
    if (char === '"') { quote = ''; continue; }
    if (char === '$' && text[index + 1] === '(') {
      const end = substitutionEnd(text, index + 2, 0);
      bodies.push(text.slice(index + 2, end));
      index = end;
      continue;
    }
    if (char === '`') {
      let end = index + 1;
      for (; end < text.length; end++) {
        if (text[end] === '\\') { end++; continue; }
        if (text[end] === '`') break;
      }
      bodies.push(text.slice(index + 1, end));
      index = end;
    }
  }
  return bodies;
}

/** Split a fragment into words on whitespace and strip quotes. */
function words(segment: string): string[] {
  const out: string[] = [];
  let current = '';
  let has = false;
  let quote = '';
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!;
    if (quote) {
      if (char === quote) quote = '';
      else if (char === '\\' && quote === '"' && index + 1 < segment.length && ESCAPABLE_IN_DOUBLE.includes(segment[index + 1]!)) current += segment[++index]!;
      else current += char;
      continue;
    }
    if (char === '\'' || char === '"') { quote = char; has = true; continue; }
    if (char === '\\' && index + 1 < segment.length && ESCAPABLE_OUTSIDE.includes(segment[index + 1]!)) {
      const next = segment[++index]!;
      if (next === '\n') continue; // Line continuation
      current += next;
      has = true;
      continue;
    }
    if (char === ' ' || char === '\t') { if (has) out.push(current); current = ''; has = false; continue; }
    current += char;
    has = true;
  }
  if (has) out.push(current);
  return out;
}

/** Lowercase the executable name after removing its path and .exe/.cmd/.bat suffix. */
function exeName(token: string): string {
  const base = token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1).toLowerCase();
  for (const suffix of ['.exe', '.cmd', '.bat']) if (base.endsWith(suffix)) return base.slice(0, -suffix.length);
  return base;
}

function isAssignment(token: string): boolean {
  const equal = token.indexOf('=');
  if (equal <= 0) return false;
  for (let index = 0; index < equal; index++) {
    const code = token.charCodeAt(index);
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (!letter && !(index > 0 && code >= 48 && code <= 57)) return false;
  }
  return true;
}

const isGlobal = (args: readonly string[]) => args.some(arg => arg === '-g' || arg === '--global' || arg === '--location=global')
  || args.some((arg, index) => arg === '--location' && args[index + 1] === 'global');

/** npm, pnpm, yarn and bun options whose next word is an argument, never a subcommand. */
const NODE_VALUE_FLAGS = new Set(['--location', '--prefix', '--registry', '--cache', '--userconfig', '--workspace', '-w', '--loglevel', '--dir', '-C', '--filter', '-F', '--cwd', '--config', '--tag']);

/** Skip options and their arguments. The first remaining word is the subcommand. */
function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg.startsWith('-')) { if (NODE_VALUE_FLAGS.has(arg)) index++; continue; }
    out.push(arg);
  }
  return out;
}

function classify(text: string, depth: number): ConfirmKind | undefined {
  if (depth < MAX_DEPTH) {
    for (const body of doubleQuotedSubstitutions(text)) {
      const found = classify(body, depth + 1);
      if (found) return found;
    }
  }
  for (const segment of splitSegments(text)) {
    const all = words(segment);
    let at = 0;
    while (at < all.length) {
      const token = all[at]!;
      if (isAssignment(token)) { at++; continue; }
      if (WRAPPERS.has(exeName(token))) {
        at++;
        while (at < all.length && all[at]!.startsWith('-')) at += WRAPPER_VALUE_FLAGS.has(all[at]!) ? 2 : 1;
        continue;
      }
      break;
    }
    if (at >= all.length) continue;
    const rawExe = all[at]!;
    const exe = exeName(rawExe);
    const args = all.slice(at + 1);
    const first = args.find(arg => !arg.startsWith('-'));
    const inVenv = rawExe.toLowerCase().includes('venv');

    if (SHELLS.has(exe)) {
      const flag = args.findIndex(arg => arg.length > 1 && arg[0] === '-' && arg[1] !== '-' && arg.includes('c'));
      if (flag >= 0 && args[flag + 1] !== undefined && depth < MAX_DEPTH) {
        const found = classify(args[flag + 1]!, depth + 1);
        if (found) return found;
      }
      continue;
    }
    if (exe === 'cmd' || exe === 'powershell' || exe === 'pwsh') {
      const flag = args.findIndex(arg => ['/c', '/k', '-command', '-c'].includes(arg.toLowerCase()));
      if (flag >= 0 && depth < MAX_DEPTH) {
        const found = classify(args.slice(flag + 1).join(' '), depth + 1);
        if (found) return found;
      }
      continue;
    }

    if (exe === 'killall' || exe === 'pkill' || exe === 'taskkill' || exe === 'xkill' || exe === 'stop-process' || exe === 'spps') return 'force-quit';
    if (exe === 'wmctrl' && args.includes('-c')) return 'force-quit';
    if (exe === 'osascript') {
      // Strip double-quoted literals including application names to inspect only script statements.
      const script = args.join('\n').replace(/"(?:[^"\\]|\\.)*"/g, '""');
      if (/\bto\s+quit\b/i.test(script) || /\bquit\s+(app|application)\b/i.test(script) || /^\s*quit\b/im.test(script)) return 'force-quit';
    }

    if (exe === 'brew' && ['install', 'reinstall', 'upgrade', 'tap'].includes(first ?? '')) return 'install';
    if (exe === 'port' && first === 'install') return 'install';
    if ((exe === 'pip' || exe === 'pip3' || exe === 'pipx') && first === 'install' && !inVenv) return 'install';
    if (/^python[\d.]*$/.test(exe) && args[0] === '-m' && args[1] === 'pip' && args.slice(2).find(arg => !arg.startsWith('-')) === 'install' && !inVenv) return 'install';
    if (exe === 'uv' && first === 'tool' && args.slice(args.indexOf('tool') + 1).find(arg => !arg.startsWith('-')) === 'install') return 'install';
    if (exe === 'npm' || exe === 'pnpm' || exe === 'yarn' || exe === 'bun') {
      // Skip options and arguments to find the subcommand. In npm ls -g install, install is a package name.
      const sub = positionals(args);
      if ((exe === 'npm' || exe === 'pnpm') && ['install', 'i', 'add'].includes(sub[0] ?? '') && isGlobal(args)) return 'install';
      if (exe === 'yarn' && sub[0] === 'global' && sub[1] === 'add') return 'install';
      if (exe === 'bun' && ['add', 'install', 'i'].includes(sub[0] ?? '') && isGlobal(args)) return 'install';
    }
    if ((exe === 'gem' || exe === 'cargo' || exe === 'go') && first === 'install') return 'install';
    if (PACKAGE_MANAGERS.has(exe) && (first === 'install' || first === 'add')) return 'install';
    if (exe === 'pacman') {
      // Combine short flags. Installation requires S (--sync) without any query, cleanup or output flag (s, i, l, g, p, c).
      const letters = args.filter(arg => /^-[A-Za-z]+$/.test(arg)).map(arg => arg.slice(1)).join('');
      const longs = args.filter(arg => arg.startsWith('--')).map(arg => arg.split('=')[0]!);
      const lookup = /[silgpc]/.test(letters) || longs.some(arg => ['--search', '--info', '--list', '--groups', '--print', '--print-format', '--clean'].includes(arg));
      if ((letters.includes('S') || longs.includes('--sync')) && !lookup) return 'install';
    }
    if ((exe === 'winget' || exe === 'choco' || exe === 'scoop') && first === 'install') return 'install';
    if (exe === 'softwareupdate' && args.some(arg => arg === '--install' || /^-[A-Za-z]*i/.test(arg))) return 'install';
    if (exe === 'mas' && first === 'install') return 'install';
    if (exe === 'installer' && args.some(arg => arg.toLowerCase() === '-pkg')) return 'install';
  }
  return undefined;
}

/** Return install for app or package installation, force-quit for forcibly closing another app, otherwise undefined. Inspect only the first 65,536 characters. */
export function confirmKind(command: string): ConfirmKind | undefined {
  if (typeof command !== 'string' || !command) return undefined;
  return classify(command.length > MAX_COMMAND ? command.slice(0, MAX_COMMAND) : command, 0);
}

/**
 * Single-line Codex execpolicy rules with alternatives at each position.
 * Prefix rules restrict argument positions, so these rules cover a superset of confirmKind and the app automatically allows extra matches.
 */
const install = /* i18n-keep: Codex rule justification for the model and Codex */ '앱이나 패키지를 설치하는 명령이라 확인을 받습니다.';
const quit = /* i18n-keep: Codex rule justification for the model and Codex */ '다른 앱을 강제로 닫는 명령이라 확인을 받습니다.';
/** Common second-position options. Positional alternatives in prefix_rule cover only one intervening option. Two or more escape the rule. */
const COMMON_OPTIONS = ['-y', '--yes', '-q', '--quiet', '-qq', '-s', '--silent', '-g', '--global', '--location=global', '--assume-yes', '--no-install-recommends'];
const PYTHONS = ['python', 'python3', 'python3.9', 'python3.10', 'python3.11', 'python3.12', 'python3.13', 'python3.14'];
const RULES: ReadonlyArray<readonly [readonly unknown[], string]> = [
  [['brew', ['install', 'reinstall', 'upgrade', 'tap']], install],
  [['brew', COMMON_OPTIONS, ['install', 'reinstall', 'upgrade', 'tap']], install],
  [['port', 'install'], install],
  [['port', COMMON_OPTIONS, 'install'], install],
  [[['pip', 'pip3', 'pipx'], 'install'], install],
  [[['pip', 'pip3', 'pipx'], COMMON_OPTIONS, 'install'], install],
  [[PYTHONS, '-m', 'pip'], install],
  [['uv', 'tool', 'install'], install],
  [['uv', COMMON_OPTIONS, 'tool', 'install'], install],
  [[['npm', 'pnpm'], ['install', 'i', 'add']], install],
  [[['npm', 'pnpm'], COMMON_OPTIONS, ['install', 'i', 'add']], install],
  [[['npm', 'pnpm'], ['-g', '--global', '--location', '--location=global']], install],
  [['yarn', 'global'], install],
  [['yarn', COMMON_OPTIONS, 'global'], install],
  [['bun', ['add', 'install', 'i']], install],
  [['bun', COMMON_OPTIONS, ['add', 'install', 'i']], install],
  [['bun', ['-g', '--global']], install],
  [['gem', 'install'], install],
  [['gem', COMMON_OPTIONS, 'install'], install],
  [['cargo', 'install'], install],
  [['cargo', COMMON_OPTIONS, 'install'], install],
  [['go', 'install'], install],
  [[['apt', 'apt-get', 'dnf', 'yum', 'zypper', 'apk', 'snap', 'flatpak'], ['install', 'add']], install],
  [[['apt', 'apt-get', 'dnf', 'yum', 'zypper', 'apk', 'snap', 'flatpak'], COMMON_OPTIONS, ['install', 'add']], install],
  [['pacman'], install],
  [[['winget', 'choco', 'scoop'], 'install'], install],
  [[['winget', 'choco', 'scoop'], COMMON_OPTIONS, 'install'], install],
  [['softwareupdate', ['-i', '--install']], install],
  [['mas', 'install'], install],
  [['installer', '-pkg'], install],
  [['killall'], quit],
  [['pkill'], quit],
  [['taskkill'], quit],
  [['xkill'], quit],
  [['wmctrl'], quit],
  [['osascript'], quit],
  [[['Stop-Process', 'stop-process', 'spps']], quit],
];

/**
 * Codex execution rules for <CODEX_HOME>/rules/lair-confirm.rules.
 * Match broadly when argument text matters (e.g. osascript quit), then let confirmKind refine the match.
 * Exclude powershell, pwsh and cmd invoked without a shell wrapper.
 */
export const CODEX_CONFIRM_RULES: string = RULES
  .map(([pattern, why]) => `prefix_rule(pattern=${JSON.stringify(pattern)}, decision="prompt", justification=${JSON.stringify(why)})`)
  .join('\n') + '\n';

/** User Codex homes already checked for cleanup of Lair rules. Read each only once per process. */
const cleanedHomes = new Set<string>();

/**
 * Write rules only in managed extra account directories when contents differ. Return success without throwing. The caller ignores the result.
 * In unmanaged default user homes never write files. Remove only unchanged files generated by older versions, preserve edits and other rules, and always return true.
 */
export async function writeCodexConfirmRules(codexHome: string, managed: boolean): Promise<boolean> {
  const file = join(codexHome, 'rules', 'lair-confirm.rules');
  if (!managed) {
    if (cleanedHomes.has(codexHome)) return true;
    try {
      // Remove only regular non-symlink files with exact generated contents. Missing files need no cleanup. Retry other failures on the next connection.
      if ((await lstat(file)).isFile() && await readFile(file, 'utf8') === CODEX_CONFIRM_RULES) await rm(file);
      cleanedHomes.add(codexHome);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') cleanedHomes.add(codexHome); }
    return true;
  }
  try {
    const current = await readFile(file, 'utf8').catch(() => undefined);
    if (current !== CODEX_CONFIRM_RULES) {
      await mkdir(join(codexHome, 'rules'), { recursive: true });
      await writeFile(file, CODEX_CONFIRM_RULES, 'utf8');
    }
    return true;
  } catch (error) {
    console.error(`Codex 확인 규칙 파일을 쓰지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
