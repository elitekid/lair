// Inspect command mode for shell model invocations bypassing app delegation tools and return names for rejection messages.
// Check only command positions. Allow arguments such as echo 'my-delegate …' or grep my-delegate file, words containing variables and ambiguous cases.
//
// Block registered scripts (kind script) from shellScripts via configureShellScripts, empty by default. Compare basenames case-insensitively after stripping .sh .cmd .bat .ps1 .exe.
// Block engine CLI forms that submit model requests (kind engine).
//   | Engine | Blocked forms | Allowed examples | Basis |
//   | claude | -p or --print before management words | --version, --help, mcp/auth/doctor/update/plugin/config | claude-worker, claude-engine and claude-cli use -p --output-format stream-json |
//   | codex | exec or e as first word after global options | app-server, login, logout, mcp, review, cloud, interactive | The app uses only app-server via codex-app-server. exec (alias e) is documented for noninteractive use. Local help unverified |
//   | grok | -p | agent stdio (app ACP), login, models, mcp, --version | grok-engine and grok-worker use agent --no-leader stdio. Official headless documentation lists grok -p |
//   | agy | -p or -p=<text> | models, --version, auth/login/logout/mcp/update | agy-engine and agy-worker use -p=<text> --output-format stream-json |
//   | opencode | run as first word after global options | acp (app), models, auth, mcp, session, serve, web | acp/agents.ts uses only acp, models and session delete. run is documented for noninteractive use. Local help unverified |
//   | gemini | -p or --prompt | --acp, mcp/extensions/auth, --version | Official Gemini CLI headless flags. Local help unverified |
//   | qwen | -p or --prompt | --acp (app), mcp/auth/extensions, --version | acp/agents.ts uses only --acp. Gemini CLI family documentation lists -p. Local help unverified |
//   | kiro-cli | none | acp and chat --list-models (app), whoami, login | chat --no-interactive appears to invoke a model but the option name is unverified, so allow it |
//   Across engines exclude --help, -h, --version and -V from model runs. Stop parsing options at --.
// Inspect nested sh -c, eval, $( ), backticks, env, sudo, xargs and timeout wrappers to depth three.
// On win32 use backslashes as path separators, backticks for escapes and doubled matching quotes inside quotes as one literal quote.
//   Recognize & as a call operator in & "C:\tools\my-delegate.cmd". Inspect dot sourcing, call, start, Start-Process, iex, Invoke-Expression, cmd /c and powershell -Command/-File.
//   Compare command names case-insensitively after stripping .exe .cmd .bat .ps1. Preserve macOS and Linux behavior.
//
// Skip values of engine options such as --system-prompt, --model and --settings when finding subcommands (see hasPromptOption). Split env -S and --split-string using env rules and append subsequent arguments without reparsing.
// Ignore quoted heredoc bodies (<<'EOF', <<"EOF"). Inspect only $( ) and backtick substitutions in unquoted bodies (<<EOF).
// Ignore definition names in name() { … } and function name { … } but inspect commands in their bodies.
//
// Text inspection misses computed names from variables or substitutions, aliases, later function calls, shell startup files, engine packages invoked via npx or node and other scripts calling engine CLIs.
//   Unlisted options and multiple values such as --allowedTools a b can leave values interpreted as management words, allowing calls through.
//   Miss combined short flags such as claude -dp. Allow interactive claude "text" and codex "text". Ignore cmd.exe caret escapes on win32.
//   Only command mode text is checked. App-launched engine processes bypass this check. It cannot prevent absolute-path invocations by engine shell tools.

export type ShellDelegationHit = { name: string; kind: 'script' | 'engine' };

/** Registered scripts forbidden in shell commands. Map lowercase extensionless lookup keys to original names for interception filenames. */
const shellScriptNames = new Map<string, string>();
const SCRIPT_EXTENSION = /\.(?:sh|cmd|bat|ps1|exe)$/i;

/** Strip extensions and lowercase for comparison. */
export const shellScriptKey = (name: string): string => name.replace(SCRIPT_EXTENSION, '').toLowerCase();

/** Replace the full script list at app startup or settings save. Trim surrounding whitespace only and keep the first name for duplicate keys. */
export function configureShellScripts(names: readonly string[]): void {
  shellScriptNames.clear();
  for (const raw of names) {
    const name = raw.trim();
    const key = shellScriptKey(name);
    if (key && !shellScriptNames.has(key)) shellScriptNames.set(key, name);
  }
}

/** Original registered names for interception filenames. First name wins for duplicate keys. */
export function shellScripts(): string[] {
  return [...shellScriptNames.values()];
}

const isShellScript = (name: string): boolean => shellScriptNames.has(shellScriptKey(name));
/** Wrappers followed by the actual command. Values list options taking one extra argument. */
const SHELL_WRAPPERS: Record<string, readonly string[]> = {
  env: ['-u', '-C', '-S'], exec: ['-a'], command: [], builtin: [], sudo: ['-u', '-g', '-h', '-p', '-C', '-U'], nohup: [], time: [], nice: ['-n'], stdbuf: [], setsid: [],
  xargs: ['-I', '-n', '-P', '-L', '-d', '-E', '-s'], timeout: ['-s', '-k'], '!': [], '{': [], then: [], do: [], else: [], elif: [], if: [], while: [], until: [],
};
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const HELP_OR_VERSION = /^(?:--help|-h|--version|-V)$/;
/** A matching first word indicates lookup or management. Compare the word itself, excluding option values. */
const CLAUDE_MANAGE = new Set(['mcp', 'auth', 'doctor', 'update', 'upgrade', 'install', 'plugin', 'plugins', 'config', 'setup-token', 'agents', 'migrate-installer']);
const GROK_MANAGE = new Set(['agent', 'login', 'logout', 'whoami', 'models', 'mcp', 'update', 'config', 'auth', 'doctor']);
const AGY_MANAGE = new Set(['models', 'auth', 'login', 'logout', 'mcp', 'update']);
const GEMINI_MANAGE = new Set(['mcp', 'extensions', 'auth', 'update']);
const CODEX_VALUE_OPTIONS = new Set(['-c', '--config', '-m', '--model', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '-a', '--ask-for-approval', '-i', '--image', '--add-dir', '--enable', '--disable', '--local-provider', '--color']);
const OPENCODE_VALUE_OPTIONS = new Set(['--log-level', '--port', '--hostname', '--cors', '-m', '--model', '--mdns-domain']);

/** Known words before --. */
function optionWords(args: string[]): string[] {
  const end = args.indexOf('--');
  return (end < 0 ? args : args.slice(0, end)).filter(item => item !== '\0');
}

// Skip engine option arguments when identifying management words. For example, claude --system-prompt mcp -p hi runs a model.
// App indicates observed use with values in app code. Documented indicates official usage without local help verification.
//   Claude (app via claude-cli, claude-engine and claude-worker) --output-format --input-format --permission-mode --permission-prompt-tool --settings --tools --append-system-prompt --model --effort --resume --mcp-config --add-dir
//   Claude (documented, unverified) --system-prompt --allowedTools/--allowed-tools --disallowedTools/--disallowed-tools --session-id --fallback-model --agents --plugin-dir --max-turns --setting-sources -r
//   agy (app via agy-engine and agy-worker) --output-format --model --effort --conversation --mode
//   Grok (app via grok-worker and grok-engine) --agent-profile --leader-socket. Documented but unverified -m/--model.
//   Gemini and Qwen (documented, unverified) -m --model --approval-mode -o --output-format --include-directories --allowed-tools --extensions -e --allowed-mcp-server-names
//   Cannot skip multiple space-separated values such as --allowedTools a b or values for unlisted options.
const CLAUDE_VALUE_OPTIONS = new Set(['--output-format', '--input-format', '--permission-mode', '--permission-prompt-tool', '--settings', '--tools', '--append-system-prompt', '--model', '--effort', '--resume', '--mcp-config', '--add-dir',
  '--system-prompt', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--session-id', '--fallback-model', '--agents', '--plugin-dir', '--max-turns', '--setting-sources', '-r']);
const AGY_VALUE_OPTIONS = new Set(['--output-format', '--model', '--effort', '--conversation', '--mode']);
const GROK_VALUE_OPTIONS = new Set(['--agent-profile', '--leader-socket', '-m', '--model']);
const GEMINI_VALUE_OPTIONS = new Set(['-m', '--model', '--approval-mode', '-o', '--output-format', '--include-directories', '--allowed-tools', '--extensions', '-e', '--allowed-mcp-server-names']);

/** Does a model execution flag precede management words? Skip arguments of value-taking options. */
function hasPromptOption(args: string[], isOption: (word: string) => boolean, manage: ReadonlySet<string>, valueOptions: ReadonlySet<string>): boolean {
  const words = optionWords(args);
  if (words.some(item => HELP_OR_VERSION.test(item))) return false;
  for (let i = 0; i < words.length; i++) {
    const item = words[i];
    if (manage.has(item)) return false;
    if (isOption(item)) return true;
    if (valueOptions.has(item)) i++;
  }
  return false;
}

/** First word after skipping top-level options and values, or undefined if absent. */
function firstSubcommand(args: string[], valueOptions: ReadonlySet<string>): string | undefined {
  const words = optionWords(args);
  for (let i = 0; i < words.length; i++) {
    const item = words[i];
    if (!item.startsWith('-')) return item;
    if (valueOptions.has(item)) i++;
  }
  return undefined;
}

/** Test whether engine arguments submit a model request. On win32 use lowercase extensionless names. Elsewhere use names unchanged. */
const ENGINE_MODEL_RUN: Record<string, (args: string[]) => boolean> = {
  claude: args => hasPromptOption(args, item => item === '-p' || item === '--print' || item.startsWith('--print='), CLAUDE_MANAGE, CLAUDE_VALUE_OPTIONS),
  codex: args => !optionWords(args).some(item => HELP_OR_VERSION.test(item)) && ['exec', 'e'].includes(firstSubcommand(args, CODEX_VALUE_OPTIONS) ?? ''),
  grok: args => hasPromptOption(args, item => item === '-p' || item.startsWith('-p='), GROK_MANAGE, GROK_VALUE_OPTIONS),
  agy: args => hasPromptOption(args, item => item === '-p' || item.startsWith('-p='), AGY_MANAGE, AGY_VALUE_OPTIONS),
  opencode: args => !optionWords(args).some(item => HELP_OR_VERSION.test(item)) && firstSubcommand(args, OPENCODE_VALUE_OPTIONS) === 'run',
  gemini: args => hasPromptOption(args, item => item === '-p' || item === '--prompt' || item.startsWith('--prompt='), GEMINI_MANAGE, GEMINI_VALUE_OPTIONS),
  qwen: args => hasPromptOption(args, item => item === '-p' || item === '--prompt' || item.startsWith('--prompt='), GEMINI_MANAGE, GEMINI_VALUE_OPTIONS),
};

/** Skip win32 dot sourcing, call, start and Start-Process options to locate the actual command. */
const START_VALUE_OPTIONS = new Set(['-argumentlist', '-workingdirectory', '-verb', '-windowstyle', '-redirectstandardinput', '-redirectstandardoutput', '-redirectstandarderror', '-credential', '-environment']);
function skipLauncherOptions(words: string[]): string[] {
  let next = 0;
  while (next < words.length && words[next] !== '\0') {
    const item = words[next];
    const lower = item.toLowerCase();
    if (item === '' || /^\/[a-z]+$/i.test(item)) next++;
    else if (lower.startsWith('-')) next += START_VALUE_OPTIONS.has(lower) ? 2 : 1;
    else break;
  }
  return words.slice(next);
}

/** Find the closing parenthesis matching the opening one at from, skipping quoted text. Return -1 if missing. */
function shellCloseParen(source: string, from: number, windows: boolean): number {
  const escape = windows ? '`' : '\\';
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const ch = source[i];
    if (ch === escape) i++;
    else if (ch === "'") { i = source.indexOf("'", i + 1); if (i < 0) return -1; }
    else if (ch === '"') { for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === escape) i++; if (i >= source.length) return -1; }
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Extract only active $( ) and backtick substitutions from unquoted heredocs. Escaped dollars and backticks are literal. Discard unmatched fragments. */
function heredocSubstitutions(body: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') i++;
    else if (ch === '$' && body[i + 1] === '(') {
      const end = shellCloseParen(body, i + 1, false);
      if (end < 0) continue;
      found.push(body.slice(i, end + 1)); i = end;
    } else if (ch === '`') {
      let end = i + 1;
      while (end < body.length && body[end] !== '`') end += body[end] === '\\' ? 2 : 1;
      if (end >= body.length) continue;
      found.push(body.slice(i, end + 1)); i = end;
    }
  }
  return found;
}

/** Characters produced by env -S escapes \f \n \r \t \v. Omit literal escapes \# \$ \\ \' \". */
const envEscapes: Record<string, string> = { f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/** Split env -S on whitespace with quotes, word-initial # comments and, outside win32, backslash escapes and a \c terminator. No substitution or variable expansion. Return undefined for unclosed quotes. */
function envSplitWords(text: string, windows: boolean): string[] | undefined {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let stopped = false;
  for (let i = 0; i < text.length && !stopped; i++) {
    const ch = text[i];
    if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return undefined;
      word += text.slice(i + 1, end); inWord = true; i = end;
    } else if (ch === '"') {
      inWord = true;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && !windows) {
          if (i + 1 >= text.length) return undefined;
          // Discard everything after the \c terminator.
          if (text[i + 1] === 'c') { stopped = true; break; }
          // Inside double quotes \_ produces one space.
          word += text[i + 1] === '_' ? ' ' : (envEscapes[text[i + 1]] ?? text[i + 1]); i++;
        }
        else word += text[i];
      }
      if (!stopped && i >= text.length) return undefined;
    } else if (ch === '\\' && !windows) {
      if (i + 1 >= text.length) return undefined;
      if (text[i + 1] === 'c') { stopped = true; break; }
      if (text[i + 1] === '_') {
        // Unquoted \_ ends the word and puts the next character at a word boundary.
        if (inWord) { words.push(word); word = ''; inWord = false; }
      } else { word += envEscapes[text[i + 1]] ?? text[i + 1]; inWord = true; }
      i++;
    } else if (ch === '#' && !inWord) {
      // Unquoted word-initial # starts a comment through end of input. Mid-word # is literal.
      break;
    } else if (/\s/.test(ch)) {
      if (inWord) { words.push(word); word = ''; inWord = false; }
    } else { word += ch; inWord = true; }
  }
  if (inWord) words.push(word);
  return words;
}

function scan(source: string, windows: boolean, depth: number): ShellDelegationHit | undefined {
  if (depth > 3) return undefined;
  const escape = windows ? '`' : '\\';
  // Remove heredoc bodies (<<EOF … EOF) as text and inspect the rest of the line. Exclude <<< from this rule.
  // Retain only executable $( ) and backtick substitutions in unquoted heredocs. Quoted delimiters (<<'EOF', <<"EOF") make the whole body literal.
  // Treat PowerShell here-string bodies (@' … '@ and @" … "@) as text too.
  if (windows) source = source.replace(/@(['"])[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*\1@/g, "''");
  else source = source.replace(/(?<!<)<<(?!<)-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm,
    (_all, quote: string, _tag: string, rest: string, body: string) => (quote ? rest : ` ${heredocSubstitutions(body).join(' ')} ${rest}`));
  const commands: string[][] = [[]];
  const nested: string[] = [];
  let word = '';
  let inWord = false;
  let unsure = false;
  const endWord = (): void => { if (inWord) commands[commands.length - 1].push(unsure ? '\0' : word); word = ''; inWord = false; unsure = false; };
  const endCommand = (): void => { endWord(); if (commands[commands.length - 1].length) commands.push([]); };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === escape) {
      if (i + 1 >= source.length) return undefined;
      if (windows && source[i + 1] === '\r' && source[i + 2] === '\n') i += 2;
      else {
        if (source[i + 1] !== '\n') { word += source[i + 1]; inWord = true; }
        i++;
      }
    } else if (ch === "'") {
      // PowerShell treats doubled single quotes inside single quotes as one quote.
      let text = '';
      let k = i + 1;
      for (; k < source.length; k++) {
        if (source[k] === "'") { if (windows && source[k + 1] === "'") { text += "'"; k++; continue; } break; }
        text += source[k];
      }
      if (k >= source.length) return undefined;
      word += text; inWord = true; i = k;
    } else if (ch === '"') {
      inWord = true;
      for (i++; i < source.length; i++) {
        if (source[i] === '"') { if (windows && source[i + 1] === '"') { word += '"'; i++; continue; } break; }
        // Inside POSIX double quotes backslash escapes only dollar, backtick, double quote, backslash and newline. Drop both characters for newline and preserve other backslashes.
        if (source[i] === escape && (windows || '$`"\\\n'.includes(source[i + 1] ?? ' '))) { if (source[i + 1] !== '\n' || windows) word += source[i + 1] ?? ''; i++; }
        else if (!windows && source[i] === '`') { const end = source.indexOf('`', i + 1); if (end < 0) return undefined; nested.push(source.slice(i + 1, end)); unsure = true; i = end; }
        else if (source[i] === '$' && source[i + 1] === '(') { const end = shellCloseParen(source, i + 1, windows); if (end < 0) return undefined; nested.push(source.slice(i + 2, end)); unsure = true; i = end; }
        else { if (source[i] === '$') unsure = true; word += source[i]; }
      }
      if (i >= source.length) return undefined;
    } else if (!windows && ch === '`') {
      const end = source.indexOf('`', i + 1);
      if (end < 0) return undefined;
      nested.push(source.slice(i + 1, end)); unsure = true; inWord = true; i = end;
    } else if (ch === '$' && source[i + 1] === '(') {
      const end = shellCloseParen(source, i + 1, windows);
      if (end < 0) return undefined;
      nested.push(source.slice(i + 2, end)); unsure = true; inWord = true; i = end;
    } else if (ch === '$') { unsure = true; word += ch; inWord = true; }
    else if (ch === '#' && !inWord) { const end = source.indexOf('\n', i); if (end < 0) break; i = end - 1; }
    // & separates commands in both dialects. A leading win32 & invokes the next word as a new command.
    // Skip only the definition name in name() {, name () and function name() {. Continue inspecting the body.
    else if (!windows && ch === '(' && /^\(\s*\)/.test(source.slice(i)) && ((): boolean => {
      const before = inWord ? [...commands[commands.length - 1], unsure ? '\0' : word] : commands[commands.length - 1];
      if (!(before.length === 1 || (before.length === 2 && before[0] === 'function'))) return false;
      if (inWord) { word = ''; inWord = false; unsure = false; } else commands[commands.length - 1].pop();
      return true;
    })()) i += (source.slice(i).match(/^\(\s*\)/) as RegExpMatchArray)[0].length - 1;
    else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '(' || ch === ')') endCommand();
    else if (/\s/.test(ch)) endWord();
    else { word += ch; inWord = true; }
  }
  endCommand();
  const lastPart = (text: string): string => text.slice(Math.max(text.lastIndexOf('/'), windows ? text.lastIndexOf('\\') : -1) + 1);
  const executed = (words: string[]): ShellDelegationHit | undefined => {
    let at = 0;
    while (at < words.length && words[at] !== '\0' && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at]) || /^\d*[<>]/.test(words[at]))) at++;
    const head = words[at];
    if (head === undefined || head === '\0') return undefined;
    const name = lastPart(head);
    // Skip the name and opening brace in function name { … } and inspect the body.
    if (head === 'function' && words.length > at + 1) {
      let body = words.slice(at + 2);
      if (body[0] === '{') body = body.slice(1);
      return executed(body);
    }
    if (isShellScript(name)) return { name, kind: 'script' };
    const key = windows ? name.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '') : name;
    const rest = words.slice(at + 1);
    if (windows) {
      if (key === '.' || key === 'call' || key === 'start' || key === 'start-process' || key === 'saps') return executed(skipLauncherOptions(rest));
      if (key === 'iex' || key === 'invoke-expression') return scan(rest.join(' '), windows, depth + 1);
      if (key === 'cmd') {
        const flag = rest.findIndex(item => /^\/[ckr]$/i.test(item));
        return flag < 0 ? undefined : scan(rest.slice(flag + 1).join(' '), windows, depth + 1);
      }
      if (key === 'powershell' || key === 'pwsh') {
        for (let next = 0; next < rest.length; next++) {
          const item = rest[next];
          if (item === '\0') return undefined;
          if (/^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(item)) return scan(rest.slice(next + 1).join(' '), windows, depth + 1);
          if (/^-f(?:i(?:l(?:e)?)?)?$/i.test(item)) return rest[next + 1] !== undefined && isShellScript(lastPart(rest[next + 1])) ? { name: lastPart(rest[next + 1]), kind: 'script' } : undefined;
        }
        return undefined;
      }
    }
    const options = Object.prototype.hasOwnProperty.call(SHELL_WRAPPERS, name) ? SHELL_WRAPPERS[name] : undefined;
    if (options) {
      // command -v and -V perform lookups only.
      if (name === 'command' && rest.some(item => /^-[A-Za-z]*[vV]/.test(item))) return undefined;
      let next = at + 1;
      while (next < words.length && words[next] !== '\0') {
        const item = words[next];
        // Inspect the env -S or --split-string command after env splits it. Following words are its arguments.
        if (name === 'env' && (item === '-S' || item === '--split-string' || /^-S.+/.test(item) || item.startsWith('--split-string='))) {
          const text = item === '-S' || item === '--split-string' ? words[next + 1] : item.startsWith('--split-string=') ? item.slice('--split-string='.length) : item.slice(2);
          const after = item === '-S' || item === '--split-string' ? next + 2 : next + 1;
          if (text === undefined || text === '\0') return undefined;
          // Split only the string under env rules. Following arguments already have quotes removed and must never be reparsed as shell statements.
          const split = envSplitWords(text, windows);
          return split === undefined ? undefined : executed([...split, ...words.slice(after)]);
        }
        if (item.startsWith('-') && item !== '-') next += options.includes(item) ? 2 : 1;
        else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(item) || ((name === 'timeout' || name === 'nice') && /^\d+(?:\.\d+)?[smhd]?$/.test(item))) next++;
        else break;
      }
      return executed(words.slice(next));
    }
    if (Object.prototype.hasOwnProperty.call(ENGINE_MODEL_RUN, key) && ENGINE_MODEL_RUN[key](rest)) return { name: key, kind: 'engine' };
    if (name === 'eval') return scan(rest.join(' '), windows, depth + 1);
    if (SHELL_INTERPRETERS.has(name)) {
      for (let next = at + 1; next < words.length; next++) {
        const item = words[next];
        if (item === '\0') return undefined;
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(item)) return words[next + 1] === undefined || words[next + 1] === '\0' ? undefined : scan(words[next + 1], windows, depth + 1);
        if (!item.startsWith('-')) return isShellScript(lastPart(item)) ? { name: lastPart(item), kind: 'script' } : undefined;
      }
    }
    return undefined;
  };
  for (const words of commands) { const found = executed(words); if (found) return found; }
  for (const inner of nested) { const found = scan(inner, windows, depth + 1); if (found) return found; }
  return undefined;
}

/**
 * Return the name and kind of a registered delegation script or model-running engine CLI invoked in command mode.
 * Check command positions only. Tokenize, split simple commands on ; & | newline and parentheses, then skip leading assignments, reserved words and wrappers like env, exec and sudo.
 * Recurse into sh -c, eval, $(…) and backticks to depth three. Return undefined without blocking ambiguous input such as unmatched quotes.
 * On win32 apply PowerShell path backslashes, & invocation and backtick escapes.
 */
export function shellDelegationTarget(source: string, platform: NodeJS.Platform = process.platform): { name: string; kind: 'script' | 'engine' } | undefined {
  return scan(source, platform === 'win32', 0);
}

/** Find the closing brace matching the opening brace at from. Skip quotes and word-initial # comments. Return -1 if missing. */
function shellCloseBrace(source: string, from: number, windows: boolean): number {
  const escape = windows ? '`' : '\\';
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const ch = source[i];
    if (ch === escape) i++;
    else if (ch === "'") { i = source.indexOf("'", i + 1); if (i < 0) return -1; }
    else if (ch === '"') { for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === escape) i++; if (i >= source.length) return -1; }
    else if (ch === '#' && (i === 0 || /\s/.test(source[i - 1]))) { i = source.indexOf('\n', i); if (i < 0) return -1; }
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Remove shell function definitions including bodies (name() { … }, name () { … } and function name { … }, only the latter on win32). They execute only when called.
 * Match headers only at command starts (input start or after ; & | ( { or newline). Match braces to locate bodies.
 * Return undefined for unparseable definitions including unmatched braces or a body missing its opening brace.
 */
function withoutFunctionDefinitions(source: string, windows: boolean): string | undefined {
  const head = windows
    ? /(^|[;&|({\n])(\s*)(function\s+[^\s;{(]+)\s*/i
    : /(^|[;&|({\n])(\s*)(function\s+[^\s;&|(){}]+(?:\s*\(\s*\))?|[A-Za-z_][\w.:+-]*\s*\(\s*\))\s*/;
  let text = source;
  for (let guard = 0; guard < 1000; guard++) {
    const found = head.exec(text);
    if (!found) return text;
    const start = found.index + found[1].length;
    let open = found.index + found[0].length;
    // Skip the parameter group in PowerShell function name($parameter) { … }.
    if (windows && text[open] === '(') {
      const close = shellCloseParen(text, open, true);
      if (close < 0) return undefined;
      open = close + 1;
      while (open < text.length && /\s/.test(text[open])) open++;
    }
    if (text[open] !== '{') return undefined;
    const close = shellCloseBrace(text, open, windows);
    if (close < 0) return undefined;
    text = `${text.slice(0, start)};${text.slice(close + 1)}`;
  }
  return undefined;
}

/**
 * For the shell delegation progress label only, strip function definitions and return the first matching registered script or engine model invocation name.
 * Ignore potentially uncalled bodies. Omit the label on ambiguous definitions (undefined). Never use this for blocking.
 */
export function shellDelegationMark(source: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const windows = platform === 'win32';
  const rest = withoutFunctionDefinitions(source, windows);
  return rest === undefined ? undefined : scan(rest, windows, 0)?.name;
}
