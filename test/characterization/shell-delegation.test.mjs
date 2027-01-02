// Pins the shell delegation check and the delegated-check command approval before they move to native code.
// Expected values live in baselines recorded with LAIR_CHAR_RECORD=1. Nothing here is written by hand.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { checkBaseline } from './harness/scenario.mjs';

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'lair-shell-delegation-')));
let api;

before(async () => {
  // The bundle loads the native module from ../documents/native beside itself, as the built app does.
  const script = join(directory, 'desktop', 'x.cjs');
  const native = `documents/native/checkpoints-${process.platform}-${process.arch}.node`;
  cpSync(join('dist', native), join(directory, native));
  await build({
    stdin: { contents: "export * from './src/backend/shell-delegation-check';\nexport * from './src/backend/delegation-command-approval';", resolveDir: process.cwd(), loader: 'ts' },
    outfile: script, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'warning',
  });
  api = createRequire(import.meta.url)(script);
});

after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));

// ---- Part 1: shell check table ----

const SCRIPTS = ['my-delegate.sh', 'AskOther', 'ask-ai.ps1', 'MY-DELEGATE', 'Büro-Helfer', 'ΟΔΟΣ', 'İnce'];

/** Show characters that are invisible in a diff. NUL, CR, LF and tab are already escaped by JSON. */
const visible = text => text.replace(/[\u000B\u000C\u0085\u00A0\u200B\u2028\u2029\u3000\uFEFF]/g,
  ch => `<U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);

/** [darwin target, darwin mark, win32 target, win32 mark] with null for undefined. */
function judge(source) {
  return ['darwin', 'win32'].flatMap(platform => {
    const hit = api.shellDelegationTarget(source, platform);
    const mark = api.shellDelegationMark(source, platform);
    return [hit ? visible(`${hit.kind}:${hit.name}`) : null, mark === undefined ? null : visible(mark)];
  });
}

const words = text => text.split(' ');
const ENGINES = words('claude codex grok agy opencode gemini qwen kiro-cli');
const ARGUMENTS = ['', '-p hi', '--print hi', '--print=hi', '--prompt hi', '--prompt=hi', '-p=hi', 'exec hi', 'e hi', 'run hi', 'hi', '-- -p hi', '-p -- --help',
  '--help -p', '-p --help', '-p -h', '-p --version', '-p -V', '-- --help', 'mcp -p', '-p mcp', '--model mcp -p hi', '-m x exec hi', '-c k=v e', '--log-level debug run', '-dp hi',
  // A variable value disappears before option values are skipped.
  '--model "$M" -p hi', '-m "$M" exec hi', '-m $M run hi', '-p "$PROMPT"', 'exec "$PROMPT"', '$FLAGS -p hi'];

const MANAGE = {
  claude: words('mcp auth doctor update upgrade install plugin plugins config setup-token agents migrate-installer'),
  grok: words('agent login logout whoami models mcp update config auth doctor'),
  agy: words('models auth login logout mcp update'),
  gemini: words('mcp extensions auth update'),
  qwen: words('mcp extensions auth update'),
};
const VALUE_OPTIONS = {
  claude: words('--output-format --input-format --permission-mode --permission-prompt-tool --settings --tools --append-system-prompt --model --effort --resume --mcp-config --add-dir --system-prompt --allowedTools --allowed-tools --disallowedTools --disallowed-tools --session-id --fallback-model --agents --plugin-dir --max-turns --setting-sources -r'),
  agy: words('--output-format --model --effort --conversation --mode'),
  grok: words('--agent-profile --leader-socket -m --model'),
  gemini: words('-m --model --approval-mode -o --output-format --include-directories --allowed-tools --extensions -e --allowed-mcp-server-names'),
  codex: words('-c --config -m --model -p --profile -s --sandbox -C --cd -a --ask-for-approval -i --image --add-dir --enable --disable --local-provider --color'),
  opencode: words('--log-level --port --hostname --cors -m --model --mdns-domain'),
};
const SUBCOMMAND = { codex: 'exec', opencode: 'run' };

const engineCases = [
  ...ENGINES.flatMap(engine => ARGUMENTS.map(args => `${engine} ${args}`.trimEnd())),
  ...Object.entries(MANAGE).flatMap(([engine, list]) => list.map(word => `${engine} ${word} -p x`)),
  ...Object.entries(VALUE_OPTIONS).flatMap(([engine, list]) => list.map(option => `${engine} ${option} mcp ${SUBCOMMAND[engine] ?? '-p'} hi`)),
  ...Object.entries(VALUE_OPTIONS).map(([engine, list]) => `${engine} ${list[0]} ${SUBCOMMAND[engine] ?? '-p'} hi`),
];

const WRAPPERS = {
  env: words('-u -C -S'), exec: ['-a'], command: [], builtin: [], sudo: words('-u -g -h -p -C -U'), nohup: [], time: [], nice: ['-n'], stdbuf: [], setsid: [],
  xargs: words('-I -n -P -L -d -E -s'), timeout: words('-s -k'), '!': [], '{': [], then: [], do: [], else: [], elif: [], if: [], while: [], until: [],
};

const wrapperCases = [
  ...Object.entries(WRAPPERS).flatMap(([wrapper, options]) => [
    `${wrapper} claude -p hi`, `${wrapper} my-delegate x`, `${wrapper} -x claude -p`, wrapper,
    ...options.flatMap(option => [`${wrapper} ${option} val claude -p hi`, `${wrapper} ${option} claude -p hi`]),
  ]),
  'command -v claude', 'command -V my-delegate', 'command -pv claude -p', 'command -p claude -p', 'command claude -p hi -v', 'command claude -p hi --verbose',
  'env A=1 B=2 claude -p', 'sudo A=1 claude -p', 'env - claude -p', 'env -i claude -p', 'env --unset NAME claude -p', 'env --unset=NAME claude -p', 'sudo --user bob claude -p',
  'timeout 5 claude -p', 'timeout 1.5s claude -p', 'timeout 10m claude -p', 'timeout 2h claude -p', 'timeout 1d claude -p', 'timeout 5x claude -p', 'timeout .5 claude -p',
  'timeout -s KILL 5 claude -p', 'timeout --signal=KILL 5 claude -p', 'timeout -k 1 5 claude -p', 'nice 10 claude -p', 'nice -n 10 claude -p', 'nice -10 claude -p',
  'sudo 5 claude -p', 'xargs -I {} claude -p {}', 'xargs -0 -n1 my-delegate', 'time -p claude -p', 'nohup claude -p &', '! claude -p', 'if claude -p; then :; fi',
  'while true; do claude -p; done', '{ claude -p; }', '/usr/bin/env claude -p', '/usr/local/bin/claude -p hi', './my-delegate.sh', 'env sudo nice timeout 1 claude -p',
];

const prefixCases = [
  'A=1 claude -p', 'A=1 B="two words" my-delegate', '_a9=x claude -p', '9a=x claude -p', 'A= claude -p', 'A+=1 claude -p',
  'FOO=$HOME claude -p hi', 'FOO="$(date)" claude -p hi', 'x=$(claude -p hi)', 'x=$(date) my-delegate', 'FOO=`date` claude -p',
  '>out claude -p', '> out claude -p', '2>err claude -p', '2> err claude -p', '<in claude -p', '>>log my-delegate', '2>&1 claude -p', 'claude -p 2>&1', 'claude -p >out',
  'echo my-delegate', 'grep my-delegate file', 'echo claude -p', 'cat claude', 'Claude -p', 'CLAUDE -p', 'claude.exe -p', 'claude.cmd -p',
];

const splitCases = [
  'env -S "claude -p hi"', "env -S 'claude -p' extra", 'env "-Sclaude -p"', "env -S'my-delegate x'", 'env --split-string "claude -p"', "env --split-string='claude -p hi'",
  'env --split-string=claude -p', 'env -S claude -p', 'env -S', 'env --split-string', 'env --split-string=', 'env -S "$CMD"', 'env -S ""', 'env -i -S "claude -p"',
  String.raw`env -S 'claude "-p" hi'`, String.raw`env -S "claude '-p' hi"`, String.raw`env -S 'claude # -p'`, String.raw`env -S 'claude a#b -p'`, String.raw`env -S '# claude -p'`,
  String.raw`env -S 'claude\_-p'`, String.raw`env -S '\_claude -p'`, String.raw`env -S '"claude\_x" -p'`, String.raw`env -S '"my-delegate\_x"'`,
  String.raw`env -S 'claude\t-p'`, String.raw`env -S 'claude\f\n\r\v-p'`, String.raw`env -S 'claude -p\c rest'`, String.raw`env -S 'claude\c -p'`, String.raw`env -S 'claude "x\c" -p'`,
  String.raw`env -S 'claude\c' -p`, String.raw`env -S 'cla\ude -p'`, String.raw`env -S 'claude \# -p'`, String.raw`env -S 'claude \$x -p'`, String.raw`env -S 'claude "\"" -p'`,
  String.raw`env -S 'claude -p \'`, String.raw`env -S 'claude -p "x\'`, `env -S 'claude -p "x'`, `env -S "claude -p 'x"`, `env -S "claude '' -p"`, String.raw`env -S 'C:\t\my-delegate.cmd'`,
  `env -S 'sh -c "claude -p"'`, `env -S 'claude' ';' -p`, `env -S 'echo' 'claude -p'`, 'env -S "echo; claude -p"',
  // Splits inside splits, including empty ones and one that yields more words than it consumed.
  'env -S env -S claude -p', "env -S 'env -S' 'claude -p'", "env -S '' env -S '' claude -p", `env -S 'env -S "a b c d e f g" h' i`, `env -S 'env -S "claude -p" x' y`,
  `env -S "A=1 B=2 C=3 env" -S "D=4 E=5 F=6 env" -S "claude -p"`, `env -S 'sudo env' -S 'my-delegate a b c'`,
];

const interpreterCases = [
  ...words('sh bash zsh dash ksh').flatMap(shell => [`${shell} -c "claude -p hi"`, `${shell} my-delegate.sh`, `${shell} -x /opt/AskOther a`]),
  "bash -lc 'claude -p'", "bash -cx 'claude -p'", "bash --norc -c 'claude -p'", "bash -o pipefail -c 'claude -p hi'", "bash -e -c 'my-delegate'", 'bash -c', 'bash -c "$CMD"',
  'bash $FLAGS -c "claude -p"', "bash -c -- 'claude -p'", 'bash script.sh claude -p', "fish -c 'claude -p'", 'bash', 'bash -l', "Bash -c 'claude -p'", "bash.exe -c 'claude -p'",
  "/bin/sh -c 'echo ok; claude -p'", "sh -c 'echo claude -p'", "sudo sh -c 'my-delegate'", 'source my-delegate.sh', '. my-delegate.sh', '. ./my-delegate.sh',
  'eval claude -p hi', 'eval "claude -p"', "eval 'echo ok && my-delegate'", 'eval', 'eval claude -p "$x"', 'eval "eval claude -p"',
];

const nestingCases = [
  '$(claude -p)', 'echo $(claude -p)', 'echo "$(claude -p)"', "echo '$(claude -p)'", 'echo `claude -p`', 'echo "`claude -p`"', "echo '`claude -p`'", '$(my-delegate)',
  '$(echo $(claude -p))', '$(echo $(echo $(claude -p)))', '$(echo $(echo $(echo $(claude -p))))', 'eval eval eval claude -p', 'eval eval eval eval claude -p',
  `sh -c 'sh -c "sh -c \\"claude -p\\""'`, 'echo $(echo ")" ; claude -p)', "echo $(echo ')' ; claude -p)", 'echo $(echo \\) ; claude -p)', 'echo $((1+2)); claude -p',
  'echo $(claude -p', 'echo "$(claude -p"', 'echo `claude -p', 'echo "`claude -p"', 'claude -p; echo $(', "claude -p; echo '", 'claude -p; echo "', 'claude -p\necho "',
  'claude -p )', '( claude -p', '(claude -p)', '((claude -p))', 'claude -p hi \\', 'claude -p hi `', 'echo $(echo "x) ; claude -p', "echo $(echo 'x) ; claude -p",
  'cla\\ude -p', 'claude \\-p', 'claude \\\n-p hi', 'cla\\\nude -p', 'claude \\\r\n-p', 'claude `\n-p', 'claude `\r\n-p', 'cla`ude -p', 'echo a\\;claude -p', 'echo a`;claude -p',
  '"claude" -p', "'claude' '-p'", 'cla"ud"e -p', "cla'ud'e -p", "'cla''ude' -p", '"cla""ude" -p', '"my ""x""" ; claude -p', "echo 'it''s' ; claude -p", '"" claude -p', "'' claude -p",
  'echo "\\"; claude -p"', 'echo "\\\\"; claude -p', 'echo "a\\\nb"; claude -p', '"cla\\\nude" -p', '"cla\\ude" -p', '"cla`"ude" -p', '"x`$(claude -p)"', '"x\\$(claude -p)"',
  '# claude -p', 'echo x # ; claude -p', 'echo x#; claude -p', '# c\nclaude -p', 'claude -p # x', 'claude # -p', "# don't\nclaude -p",
  'echo a;claude -p', 'echo a & claude -p', 'echo a&&claude -p', 'echo a || claude -p', 'echo a | claude -p', 'echo a\nclaude -p', 'echo a\r\nclaude -p\r\n', ';;claude -p;;',
  '$CLAUDE -p', '$HOME/bin/claude -p', 'claude$X -p', 'claude $X', 'claude "$X"', 'claude -p$X', '"$DIR/my-delegate"', '${BIN} -p', 'my-delegate $1', '$(which claude) -p', '`which claude` -p',
];

const functionCases = [
  'f() { claude -p; }', 'f () { claude -p; }', 'f ( ) { my-delegate; }', 'function f { claude -p; }', 'function f() { claude -p; }', 'function f () { claude -p; }',
  'f() {\n claude -p\n}\nf', 'f(){ echo; }; claude -p', 'function f { echo; }; my-delegate', 'claude() { echo; }', 'my-delegate() { echo; }', 'function my-delegate { echo; }',
  'claude ()', 'claude () -p', 'echo hi () ; claude -p', 'a b() { claude -p; }', 'f() ( claude -p )', 'f() claude -p', 'f()', 'function f', 'function', 'function f claude -p',
  'f() { claude -p', 'f() { echo }; claude -p', 'f() { "}"; }; claude -p', "f() { '}'; }; claude -p", 'f() { # }\n echo; }; claude -p', 'f() { echo \\}; }; claude -p',
  'f() { echo a#}; claude -p', 'f() { # no newline }', 'f() { " }', "f() { ' }", 'f() { { :; }; }; claude -p', 'echo "; f() {"; claude -p', "echo '\nf() { }'; claude -p",
  'x; f() { claude -p; }; g() { my-delegate; }', 'a.b:c+d-e() { claude -p; }', 'true && f() { claude -p; }', '{ f() { claude -p; }; }', 'FUNCTION f { claude -p }',
  'function f($a) { claude -p }', 'function f($a, $b) { echo }; claude -p', 'function f($a = (1)) { claude -p }', 'function f($a { claude -p }', 'function f { claude -p `} }',
  'Function Invoke-It {\r\n claude -p\r\n}\r\n', 'function f { echo `} }; claude -p',
  ['999 definitions then claude -p', `${'f(){ :; };'.repeat(999)}claude -p`], ['1000 definitions then claude -p', `${'f(){ :; };'.repeat(1000)}claude -p`],
];

const heredocCases = [
  'cat <<EOF\nclaude -p\nEOF', "cat <<'EOF'\n$(claude -p)\nEOF", 'cat <<"EOF"\n`claude -p`\nEOF', 'cat <<EOF\n$(claude -p)\nEOF', 'cat <<EOF\n`claude -p`\nEOF',
  'cat <<EOF\n\\$(claude -p)\nEOF', 'cat <<EOF\n\\`claude -p\\`\nEOF', 'cat <<EOF\n$(claude -p\nEOF', 'cat <<EOF\n`claude -p\nEOF', 'cat <<EOF\n`a\\`b` $(my-delegate)\nEOF',
  "cat <<EOF\ndon't $(claude -p)\nEOF", 'cat <<-EOF\n\tclaude -p\n\tEOF\nmy-delegate', 'cat << EOF\nclaude -p\nEOF', 'cat <<- "EOF"\nclaude -p\nEOF',
  'cat <<<EOF\nclaude -p\nEOF', 'cat <<< "claude -p"', 'cat <<< $(claude -p)', 'cat <<EOF; claude -p\nx\nEOF', 'cat <<EOF | claude -p\nx\nEOF', 'cat <<EOF\nx\nEOF\nclaude -p',
  "cat <<'EOF'; claude -p\nx\nEOF", 'cat <<EOFX\nclaude -p\nEOF', 'cat <<EOFX\nclaude -p\nEOF\nmy-delegate', 'cat <<EOFX\nx\nEOFX\nclaude -p', 'cat <<END-X\nbody\nEND-X\nclaude -p hi\nEND',
  'cat <<EOF\nclaude -p', "cat <<'EOF'\nclaude -p", 'cat <<EOF\n  EOF\nclaude -p\nEOF', 'cat <<EOF\nEOF  \nclaude -p', 'cat <<EOF\nEOF x\nclaude -p\nEOF',
  'cat <<A\nclaude -p\nA\ncat <<B\nmy-delegate\nB', 'cat <<A <<B\nclaude -p\nA\nmy-delegate\nB', 'cat <<A\nx\nA\nclaude -p\ncat <<A\ny\nA',
  'cat <<EOF\r\nclaude -p\r\nEOF\r\n', 'cat <<EOF\r\nx\r\nEOF\r\nclaude -p\r\n', 'cat <<EOF\nx\nEOF\u2028claude -p', 'cat <<EOF\nx\u2028EOF\nclaude -p\nEOF',
  'cat <<1\nclaude -p\n1', 'cat <<\\EOF\nclaude -p\nEOF', 'echo "<<EOF"\nclaude -p x\nEOF', '# <<EOF\nclaude -p\nEOF', 'echo $((1<<n))\nclaude -p\nn',
  'sh <<EOF\nclaude -p\nEOF', 'cat <<EOF\nf() {\nEOF\nclaude -p', "cat <<EOF\n'\nEOF\nclaude -p", '$(cat <<EOF\nclaude -p\nEOF\n)',
];

const windowsCases = [
  "@'\nclaude -p\n'@", '@"\nclaude -p\n"@', "$x = @'\r\nclaude -p\r\n'@\r\nmy-delegate", '@"\n$(claude -p)\n"@', "@'\nclaude -p", "@' x '@ ; claude -p", "@'\nx\n '@\nclaude -p", "@'\nx\n\"@\nclaude -p",
  "echo 'a''; claude -p; '''", "'C:\\o''brien\\claude' -p", '"a""b"; claude -p', '& claude -p', '& "claude" -p', '& { claude -p }', '$x | & my-delegate',
  String.raw`& "C:\tools\my-delegate.cmd"`, String.raw`C:\tools\my-delegate.cmd a`, String.raw`C:\tools\claude.exe -p`, 'C:/tools/claude.exe -p', String.raw`.\my-delegate.ps1`,
  String.raw`"C:\Program Files\x\AskOther.BAT"`, String.raw`'C:\x\ASK-AI' -x`, 'MY-DELEGATE.EXE', 'My-Delegate.Ps1', 'my-delegate.sh.exe', 'my-delegate.txt',
  'Claude.EXE -p', 'claude.cmd -p', 'CLAUDE.BAT -p', 'claude.ps1 -p', 'claude.sh -p', 'Codex.Cmd exec x', 'KIRO-CLI.exe -p',
  String.raw`. .\my-delegate.ps1`, '. claude -p', 'call my-delegate.cmd', 'call claude -p', 'CALL "claude.cmd" -p', 'start claude -p', 'start "" claude -p', 'start "title" claude -p',
  'start /b /wait claude -p', 'start /min my-delegate', 'Start-Process claude -ArgumentList -p', 'Start-Process -FilePath claude -ArgumentList "-p hi"',
  "Start-Process -FilePath claude -ArgumentList '-p','hi'", 'Start-Process -WorkingDirectory C:/x -Verb runas claude -p', 'Start-Process -Wait -NoNewWindow claude -p',
  'saps my-delegate', 'start-process -windowstyle hidden -credential c -environment e my-delegate', 'Start-Process -RedirectStandardInput a -RedirectStandardOutput b -RedirectStandardError c claude -p',
  'Start-Process $x claude -p', 'Start-Process', 'iex "claude -p"', 'Invoke-Expression "claude -p"', "IEX 'my-delegate'", 'iex $cmd', 'iex', 'iex (claude -p)',
  'cmd /c claude -p', 'cmd /c "claude -p"', 'cmd.exe /C my-delegate', 'cmd /k claude -p', 'cmd /r claude -p', 'cmd /d /s /c "claude -p"', 'cmd claude -p', 'cmd /q claude -p', 'cmd /c', 'cmd /c ^claude -p',
  'powershell -Command "claude -p"', 'pwsh -c "claude -p"', 'pwsh -co claude -p', 'pwsh -com claude -p', 'pwsh -comm claude -p', 'pwsh -comma claude -p', 'pwsh -comman claude -p',
  'PowerShell.exe -COMMAND "my-delegate"', 'pwsh -commands claude -p', 'pwsh -NoProfile -ExecutionPolicy Bypass -Command "claude -p"', 'pwsh claude -p', 'pwsh $x -c "claude -p"', 'pwsh -c',
  'powershell -File my-delegate.ps1', String.raw`powershell -f C:\x\AskOther.ps1 a`, 'pwsh -fi ask-ai.ps1', 'pwsh -fil ask-ai', 'pwsh -FILE my-delegate', 'pwsh -File other.ps1', 'pwsh -File', 'pwsh -File claude.ps1',
  'pwsh -EncodedCommand AAAA', 'pwsh -ec AAAA', 'env.exe claude -p', 'SUDO claude -p', 'eval.exe claude -p', 'echo a`;claude -p', 'echo "a`"; claude -p"', 'echo C:\\x\\; claude -p',
  'if ($x) { claude -p }', 'foreach ($a in $b) { my-delegate $a }', '$r = claude -p', '$r=$(claude -p)', '<# claude -p #>', 'claude -p `# x',
];

const SPACES = ['\u00A0', '\u3000', '\u2028', '\u2029', '\uFEFF', '\u000B', '\u000C', '\r', '\t', '\u0085', '\u200B'];
const textCases = [
  ...SPACES.flatMap(ch => [`claude${ch}-p${ch}hi`, `echo x;${ch}my-delegate`, `my-delegate${ch}x`]),
  ...SPACES.map(ch => `env -S 'claude${ch}-p'`),
  'claude -p "안녕 세상"', 'echo 안녕; claude -p 🚀', '안녕 claude -p', 'claude안 -p', '🚀 claude -p', 'echo \\🚀; claude -p', '클로드 -p', 'Büro-Helfer', 'BÜRO-HELFER.sh', 'büro-helfer.EXE',
  'Bu\u0308ro-Helfer', 'ΟΔΟΣ', 'οδος', 'οδοσ', 'ΟΔΟΣ.sh', 'ΟΔΟΣx', 'İnce', 'i\u0307nce', 'ince', 'INCE', 'askother', 'ASKOTHER.bat', 'AskOther.ps1.sh', 'ask-ai', 'ask-ai.sh', '/a/b/my-delegate.sh',
  String.raw`a\b\my-delegate`, 'my-delegate/', '/', '.sh', 'claude \0 -p', '\0', '\0 claude -p', 'env \0 claude -p', 'bash \0 -c "claude -p"', 'pwsh \0 -c "claude -p"', 'cla\0ude -p',
  '', ' ', '\n', ';', '&', '|', '()', '$()', '``', "''", '""', '\\', '`', '#', '$', '=', '{', '}',
];

const TABLE = { engine: engineCases, wrapper: wrapperCases, prefix: prefixCases, envSplit: splitCases, interpreter: interpreterCases, nesting: nestingCases,
  function: functionCases, heredoc: heredocCases, windows: windowsCases, text: textCases };

/** Registration edge cases recorded apart from the main table. */
const REGISTRATIONS = [[], ['', '   ', '.sh', '.EXE'], ['  spaced.sh  ', 'SPACED', 'a.sh.cmd', 'a.sh', 'a'], ['\u00A0nb\u3000', '\uFEFFbom\u2028', '\u0085nel\u200B'], SCRIPTS];
const KEY_NAMES = [...SCRIPTS, '', '.sh', 'a.sh.cmd', 'A.CMD', 'a.Bat', 'a.PS1', 'a.Exe', 'a.py', 'a.sh ', 'İ.SH', 'ΟΔΟΣ', 'Σ', 'STRASSE', 'ẞ', 'dir/Name.sh'];

test('shell delegation check table', () => {
  const registrations = REGISTRATIONS.map(names => {
    api.configureShellScripts(names);
    return { names: names.map(visible), scripts: api.shellScripts().map(visible), probe: judge('my-delegate; spaced; a; nb; bom; claude -p') };
  });
  const keys = KEY_NAMES.map(name => [visible(name), visible(api.shellScriptKey(name))]);
  api.configureShellScripts(SCRIPTS);
  const rows = Object.entries(TABLE).flatMap(([group, cases]) => cases.map(item => {
    const [label, source] = Array.isArray(item) ? item : [item, item];
    const [darwinTarget, darwinMark, win32Target, win32Mark] = judge(source);
    return { group, input: visible(label), darwinTarget, darwinMark, win32Target, win32Mark };
  }));
  checkBaseline('shell-delegation-check', { registrations, keys, rows });
});

const FRAGMENTS = [...ENGINES, 'claude', 'claude', 'codex', 'my-delegate', 'AskOther.cmd', 'ask-ai.ps1', '-p', '-p', '-p', '--print', '--prompt', 'exec', 'run', 'mcp', '--help', '--', '--model', '-m', '-c',
  'env', '-S', 'sudo', 'bash', 'eval', 'cmd', '/c', 'pwsh', 'iex', 'start', 'echo', 'A=1', '$X', "'", '"', '$(', '(', ')', ')', '`', ';', '|', '&', '\n', '\n', '<<EOF', 'EOF', "<<'EOF'", "@'", "'@",
  '{', '}', 'function', 'f', ' ', '\\', '#', '>', '/', '\r\n'];

/** Small LCG with a fixed seed so that every run builds the same commands. */
function randomCommands(count) {
  let state = 20270102;
  const next = limit => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 16) % limit;
  };
  return Array.from({ length: count }, () => {
    let command = '';
    for (let left = 2 + next(12); left > 0; left--) command += FRAGMENTS[next(FRAGMENTS.length)] + (next(10) < 7 ? ' ' : '');
    return command;
  });
}

test('shell delegation check on generated commands', () => {
  api.configureShellScripts(SCRIPTS);
  const results = randomCommands(400).map(command => JSON.stringify(judge(command)));
  assert.ok(results.some(row => row !== '[null,null,null,null]'), 'no generated command matched anything');
  checkBaseline('shell-delegation-random', results);
});

test('shell delegation check sees past variables and Windows shell names', () => {
  api.configureShellScripts(SCRIPTS);
  const name = (source, platform) => api.shellDelegationTarget(source, platform)?.name;
  const blocked = ['claude --model "$M" -p hi', 'codex -m "$M" exec hi', 'FOO=$HOME claude -p hi', 'PATH="$HOME/bin:$PATH" codex exec hi', 'env OUT=$(mktemp) claude -p hi', 'NOTE="review $FILE" claude -p "$NOTE"'];
  for (const source of blocked) assert.ok(name(source, 'darwin'), source);
  for (const source of ['bash.exe -c "claude -p"', String.raw`"C:\Program Files\Git\bin\Bash.EXE" -lc 'codex exec hi'`]) assert.ok(name(source, 'win32'), source);
  const allowed = ['claude --model "$M" mcp list', 'claude --model "$M" --version', 'codex -c "$KEY" login', 'FOO=$HOME echo claude -p', 'OUT=$HOME/claude', '$FOO claude -p', 'command -v claude', 'bash.exe -c "echo claude -p"', 'bash -c "A=1; claude -p $X --help"'];
  for (const source of allowed) for (const platform of ['darwin', 'win32']) assert.equal(name(source, platform), undefined, `${platform} ${source}`);
});

// ---- Part 2: delegated check approval table ----

const NETWORK = { key: 'wireExtra.approval.network', args: { target: 'example.com' } };
const INSIDE = ['<inside>'];
const MODES = ['ask', 'workspace', 'full'];

const approvalCases = [
  // Turn mode (or a missing turn or execution) against the direct approval override.
  ...['ask', 'workspace', 'full', 'unset', 'no-execution', 'missing'].flatMap(turn => [undefined, ...MODES].map(direct => ({ name: `turn ${turn}, direct ${direct ?? 'none'}`, turn, direct, targets: INSIDE }))),
  ...MODES.map(direct => ({ name: `no session, direct ${direct}`, session: 'none', direct })),
  { name: 'no session, no direct', session: 'none' },
  ...[undefined, ...MODES].flatMap(direct => [
    { name: `closing, direct ${direct ?? 'none'}`, closing: 'before', direct },
    { name: `aborted, direct ${direct ?? 'none'}`, abort: 'before', direct },
  ]),
  // Workspace targets.
  ...Object.entries({
    'no targets': undefined, 'empty list': [], 'inside file': INSIDE, 'relative inside': ['inside.txt'], 'missing file inside': ['sub/new/file.txt'], 'root itself': ['.'], 'outside': ['<outside>'],
    'inside then outside': ['<inside>', '<outside>'], 'parent segment': ['sub/../inside.txt'], 'data directory': ['<data>'], 'file in data directory': ['<data>/app.db'], 'new file in data directory': ['<data>/new.db'],
    'empty path': [''], 'NUL path': ['a\0b'], 'overlong path': ['<long>'],
  }).map(([name, targets]) => ({ name: `workspace ${name}`, turn: 'workspace', targets })),
  { name: 'workspace symlink leaving the root', turn: 'workspace', targets: ['<link>/out.txt'], symlink: true },
  { name: 'workspace symlink itself', turn: 'workspace', targets: ['<link>'], symlink: true },
  ...['ask', 'full'].map(turn => ({ name: `${turn} ignores outside targets`, turn, targets: ['<outside>'] })),
  // State that changes while the workspace check is awaited, and the same changes where nothing is awaited.
  ...['workspace', 'ask', 'full'].flatMap(turn => [INSIDE, ['<outside>']].flatMap(targets => [
    { swap: 'replaced' }, { swap: 'gone' }, { swap: 'throws' }, { closing: 'during' }, { abort: 'during' },
  ].map(change => ({ name: `${turn} ${targets[0]} then ${JSON.stringify(change)}`, turn, targets, ...change })))),
  // Decisions from ask() and failures.
  ...['accept', 'decline', 'cancel', 'rejects', 'throws'].flatMap(answer => [
    { name: `ask answers ${answer}`, answer },
    { name: `workspace outside, ask answers ${answer}`, turn: 'workspace', targets: ['<outside>'], answer },
  ]),
  { name: 'language lookup throws', language: 'throws' },
  { name: 'language lookup throws in full mode', turn: 'full', language: 'throws' },
  { name: 'first session lookup throws', sessionThrows: true },
  { name: 'closing check throws', closing: 'throws' },
  // Settings assistant conversations.
  ...MODES.flatMap(turn => [
    { name: `assistant, turn ${turn}`, assistant: true, turn, targets: INSIDE },
    { name: `assistant, direct ${turn}`, assistant: true, direct: turn, targets: INSIDE },
  ]),
  // Reason and command shown on the card.
  ...['ko', 'en'].flatMap(language => [
    { name: `plain reason ${language}`, language, request: { reason: 'why', details: 'ignored' } },
    { name: `no reason ${language}`, language, request: { reason: undefined } },
    { name: `network with details ${language}`, language, request: { reasonI18n: NETWORK, reason: 'why', details: 'curl https://example.com' } },
    { name: `network without details ${language}`, language, request: { reasonI18n: NETWORK } },
    { name: `network with empty details ${language}`, language, request: { reasonI18n: NETWORK, details: '' } },
    { name: `network without command ${language}`, language, request: { reasonI18n: NETWORK, command: undefined, details: 'curl x' } },
    { name: `network without arguments ${language}`, language, request: { reasonI18n: { key: NETWORK.key }, reason: 'fallback', details: 'curl y' } },
    { name: `other reason key ${language}`, language, request: { reasonI18n: { key: 'wireExtra.approval.confirmInstall' }, reason: 'why', details: 'ignored' } },
    { name: `unknown reason key ${language}`, language, request: { reasonI18n: { key: 'no.such.key' }, reason: 'fallback', details: 'ignored' } },
  ]),
  { name: 'short reason ending in a lone high surrogate', request: { reason: 'x\uD800' } },
  { name: 'short reason ending in a lone low surrogate', request: { reason: 'x\uDC00' } },
  // The emoji starts pad UTF-16 units before the 22000 limit, counting the app prefix.
  ...['ko', 'en'].flatMap(language => [
    { name: `long reason cut inside a pair ${language}`, language, pad: 1 },
    { name: `long reason ending on a pair ${language}`, language, pad: 2 },
    { name: `long reason cut before a pair ${language}`, language, pad: 0 },
  ]),
];

function places() {
  const root = join(directory, 'root');
  const data = join(root, 'data');
  const outside = join(directory, 'outside');
  mkdirSync(data, { recursive: true });
  mkdirSync(outside, { recursive: true });
  for (const file of [join(root, 'inside.txt'), join(data, 'app.db'), join(outside, 'out.txt')]) writeFileSync(file, 'x');
  const link = join(root, 'link');
  if (process.platform !== 'win32') symlinkSync(outside, link);
  const target = given => given.replace('<inside>', join(root, 'inside.txt')).replace('<outside>', join(outside, 'out.txt'))
    .replace('<data>', data).replace('<link>', link).replace('<long>', 'a/'.repeat(40_000));
  return { root, data, target };
}

const placeholder = text => text === undefined ? null : text.replaceAll(directory, '<dir>');

/** Long card text keeps its length, start and last code units so that a cut inside a surrogate pair shows. */
function shownText(text) {
  if (text === undefined || text.length <= 200) return placeholder(text);
  return { length: text.length, head: text.slice(0, 40), tail: Array.from({ length: 4 }, (_, i) => text.charCodeAt(text.length - 4 + i).toString(16)) };
}

async function approve(spec, place) {
  const { turn = 'ask', direct, targets, answer = 'accept', language = 'ko' } = spec;
  const controller = new AbortController();
  const turns = turn === 'missing' ? []
    : [{ id: 'turn', ...(turn === 'no-execution' ? {} : { execution: turn === 'unset' ? {} : { approval: turn } }) }];
  const session = { turns, ...(spec.assistant ? { settingsAssistant: true } : {}) };
  let sessionCalls = 0;
  let closingCalls = 0;
  let shown;
  const deps = {
    session() {
      const again = ++sessionCalls > 1;
      if (spec.sessionThrows || (again && spec.swap === 'throws')) throw new Error('session failed');
      if (spec.session === 'none' || (again && spec.swap === 'gone')) return undefined;
      return again && spec.swap === 'replaced' ? { ...session } : session;
    },
    closing() {
      closingCalls++;
      if (spec.closing === 'throws') throw new Error('closing failed');
      return spec.closing === 'before' || (spec.closing === 'during' && closingCalls > 1);
    },
    textLanguageOf() {
      if (language === 'throws') throw new Error('language failed');
      return language;
    },
    ask(request) {
      shown = request;
      if (answer === 'throws') throw new Error('ask failed');
      return answer === 'rejects' ? Promise.reject(new Error('ask failed')) : Promise.resolve(answer);
    },
  };
  const request = { kind: 'command', command: 'npm test', cwd: place.root, reason: 'because', signal: controller.signal,
    ...(targets ? { targets: { tool: 'write', paths: targets.map(place.target) } } : {}), ...spec.request };
  if (spec.abort === 'before') controller.abort();
  const pending = api.checkDelegationCommandApproval(deps, 'turn', place.root, place.data, request, direct);
  if (spec.abort === 'during') controller.abort();
  const result = await pending.catch(error => `rejected: ${error.message}`);
  // Everything except command and reason reaches the card unchanged.
  if (shown) for (const key of Object.keys(request)) if (key !== 'command' && key !== 'reason') assert.equal(shown[key], request[key], `${spec.name}: ${key}`);
  return { result, shown };
}

test('delegated check command approval table', async () => {
  const place = places();
  const prefix = {};
  for (const language of ['ko', 'en']) prefix[language] = (await approve({ language, request: { reason: '' } }, place)).shown.reason.length;
  const rows = [];
  for (const spec of approvalCases) {
    // Windows needs extra rights to create symbolic links.
    if (spec.symlink && process.platform === 'win32') continue;
    const request = spec.pad === undefined ? spec.request
      : { reason: `${'a'.repeat(22000 - prefix[spec.language] - spec.pad)}😀tail` };
    const { result, shown } = await approve({ ...spec, request }, place);
    const { name, ...input } = spec;
    rows.push({ name, input, result, asked: shown ? { command: placeholder(shown.command), reason: shownText(shown.reason) } : null });
  }
  checkBaseline('shell-delegation-approval', rows,
    process.platform === 'win32' ? expected => expected.filter(row => !row.input.symlink) : undefined);
});
