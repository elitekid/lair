// Effective capabilities provided by worker adapters, including Claude's read-only research shell
// and commandOutputLimit. The runner passes these in WorkerInput.capabilities.
// MODE_REQUIREMENTS in shared/worker-capabilities.ts defines desired capabilities. This module determines actual capabilities.
import type { EngineId } from '../../shared/core-types';
import type { WorkerModeId } from '../../shared/role-policy';
import type { WorkerCapabilities, WorkerFiles, WorkerShell, WorkerWeb, WorkerWrite } from '../../shared/worker-capabilities';
import { engineText, type InstructionLanguage } from '../../shared/engine-text';
import { DELEGATION_TEXT } from './texts';

function caps(files: WorkerFiles, shell: WorkerShell, write: WorkerWrite, web: WorkerWeb, limit?: number): WorkerCapabilities {
  return { files, shell, write, web, appTools: false, priorResults: false, followup: false, ...(limit !== undefined ? { commandOutputLimit: limit } : {}) };
}

// Command output limits in characters. Claude Bash allows 30,000 inline (https://code.claude.com/docs/en/tools-reference).
// Codex unified_exec defaults to 10,000 tokens at about 4 bytes each (https://raw.githubusercontent.com/openai/codex/main/codex-rs/core/src/unified_exec/mod.rs).
const CLAUDE_OUTPUT_LIMIT = 30_000;
const CODEX_OUTPUT_LIMIT = 40_000;

/**
 * Effective capabilities per engine and mode. Callers check mode support separately.
 * For unverified combinations, conservatively set shell and web to none even if MODE_REQUIREMENTS requests more.
 */
export function effectiveCapabilities(engine: EngineId, mode: WorkerModeId): WorkerCapabilities {
  switch (engine) {
    case 'claude':
      // claude-worker.ts --tools grants Read,Glob,Grep plus Edit,Write for writing, Bash for verification or optional WebSearch,WebFetch for research. Generation gets ''.
      // Web requires research && input.web.off !== true. Verification asks for Bash approval per command.
      // Research uses a read-only offline sandbox on macOS/Linux and engine read-command rules on Windows for the same capability.
      if (mode === 'research') return caps('scope', 'read-only', 'none', 'policy', CLAUDE_OUTPUT_LIMIT);
      if (mode === 'check') return caps('scope', 'approval', 'none', 'none', CLAUDE_OUTPUT_LIMIT);
      if (mode === 'write') return caps('copy', 'none', 'copy', 'none');
      return caps('none', 'none', 'none', 'none');
    case 'codex':
      // codex-app-server.ts uses readOnly for research and plan with networkAccess false.
      // codex-worker.ts inherits web policy only for research. Verification uses the untrusted command approval path.
      // Writing uses on-request and workspaceWrite restricted to the copy. Commands run sandboxed and approval requests are denied.
      if (mode === 'research') return caps('scope', 'read-only', 'none', 'policy', CODEX_OUTPUT_LIMIT);
      if (mode === 'check') return caps('scope', 'approval', 'none', 'none', CODEX_OUTPUT_LIMIT);
      if (mode === 'write') return caps('copy', 'copy', 'copy', 'none', CODEX_OUTPUT_LIMIT);
      // Generation uses approvalPolicy never and the research read-only sandbox. Assume minimal capabilities because tool use is unverified.
      return caps('none', 'none', 'none', 'none');
    case 'grok':
      // grok-worker.ts blocks tools for generation (textOnly), routes only WRITE_TOOLS through judgeWrite for writing and denies COMMAND_TOOL outside verification.
      // Verification routes run_terminal_command through askCommand. Web requires workerWebOn (research and conversation policy). Reads stay in the working directory.
      if (mode === 'research') return caps('scope', 'none', 'none', 'policy');
      if (mode === 'check') return caps('scope', 'approval', 'none', 'none');
      if (mode === 'write') return caps('copy', 'none', 'copy', 'none');
      return caps('none', 'none', 'none', 'none');
    case 'agy':
      // agy-home.ts denies write_file, command and mcp for research with --mode plan in agy-worker.ts. Allow read_url only with web enabled.
      // Generation denies even read_file. Writing allows write_file only under the copy root and denies command. Verification allows command and denies write_file.
      // agy-worker.ts requires full conversation approval for verification. Use approval as the closest match despite the lack of per-command prompts.
      // Research, writing and verification omit read_file from deny lists. Scope restrictions remain unverified.
      // agy 1.2.7 retired list_dir, grep_search and find_by_name, so search needs a command. Only verification can run one.
      if (mode === 'research') return { ...caps('scope', 'none', 'none', 'policy'), search: false };
      if (mode === 'check') return caps('scope', 'approval', 'none', 'none');
      if (mode === 'write') return { ...caps('copy', 'none', 'copy', 'none'), search: false };
      return caps('none', 'none', 'none', 'none');
    case 'opencode':
    case 'kiro':
    case 'qwen':
      // acp/engine.ts denies generation permissions, confines reads and searches to the working directory and checks write targets against the copy.
      // Verification execute uses onApproval per command. Deny everything else including fetch (web none). clientCapabilities terminal false disables app terminals.
      // acp/worker.ts declines onApproval for research, generation and writing.
      if (mode === 'research') return caps('scope', 'none', 'none', 'none');
      if (mode === 'check') return caps('scope', 'approval', 'none', 'none');
      if (mode === 'write') return caps('copy', 'none', 'copy', 'none');
      return caps('none', 'none', 'none', 'none');
    default:
      // Assume minimal capabilities for unknown engines.
      return caps('none', 'none', 'none', 'none');
  }
}

/** One line grouping modes with identical capabilities. */
export function abilityLine(input: { label: string; modes: WorkerModeId[]; caps: WorkerCapabilities }, language: InstructionLanguage): string {
  const text = engineText(DELEGATION_TEXT.ability, language);
  const { caps: have } = input;
  const names: string[] = [];
  if (have.files === 'scope') names.push(have.search === false ? text.filesScopeKnown : text.filesScope);
  if (have.files === 'copy') names.push(text.filesCopy);
  if (have.shell === 'read-only') names.push(text.shellReadOnly);
  if (have.shell === 'approval') names.push(text.shellApproval);
  if (have.shell === 'copy') names.push(text.shellCopy);
  if (have.write === 'copy') names.push(text.writeCopy);
  if (have.web === 'policy') names.push(text.web);

  const lacks: string[] = [];
  if (have.search === false) lacks.push(text.noSearch);
  if (have.shell === 'none') lacks.push(text.noShell);
  if (have.write === 'none') lacks.push(text.noWrite);
  if (have.web === 'none') lacks.push(text.noWeb);
  // Workers lack app tools, previous results and follow-up delegation.
  lacks.push(text.appTools, text.priorResults, text.followup);

  const modes = input.modes.map(mode => text.modeNames[mode]).join(', ');
  return text.line(input.label, modes, names.length ? names.join(', ') : text.none, lacks.join(', '));
}
