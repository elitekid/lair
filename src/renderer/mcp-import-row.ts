// MCP import candidate row shared by settings and migration review panels.
// Insert text via textContent (node) and select messages by code only.
import { MCP_SOURCES, type McpImportCandidate, type McpImportReconnect, type McpSourceKind } from '../shared/mcp-types.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t } from '../shared/i18n/engines.js';
import { node } from './util.js';

export interface CandidateRowOptions {
  checked: boolean;
  /** Allow external disabling during requests. Always disable refused and imported entries. */
  disabled: boolean;
  onToggle(checked: boolean): void;
}

/** Source tool name */
export const MCP_SOURCE_TOOLS: Record<McpSourceKind, string> = {
  'claude-user': 'Claude',
  'claude-project': 'Claude',
  'codex-user': 'Codex',
  'cursor-user': 'Cursor',
  'cursor-project': 'Cursor',
  'windsurf-user': 'Windsurf',
  'devin-user': 'Devin Local',
  'devin-project': 'Devin Local',
  'gemini-user': 'Gemini CLI',
  'gemini-project': 'Gemini CLI',
  'copilot-user': 'Copilot CLI',
  'copilot-project': 'Copilot CLI',
  'vscode-user': 'VS Code',
  'vscode-project': 'VS Code',
  'cline-user': 'Cline',
  'roo-user': 'Roo Code',
  'roo-project': 'Roo Code',
  'claude-desktop': 'Claude Desktop',
  'opencode-user': 'OpenCode',
  'opencode-project': 'OpenCode',
  'qwen-user': 'Qwen Code',
  'qwen-project': 'Qwen Code',
  'kiro-user': 'Kiro',
  'kiro-project': 'Kiro',
  'agy-user': 'Antigravity',
  'agy-project': 'Antigravity',
};

/** Tool name followed by user or project scope */
export function sourceName(kind: McpSourceKind): string {
  return t(`engines.mcp.import.scope.${MCP_SOURCES[kind].scope}`, { tool: MCP_SOURCE_TOOLS[kind] });
}

/** Server row reconnection notice */
export function reconnectLine(reasons: readonly McpImportReconnect[]): string {
  return t('engines.mcp.reconnect.line', { reasons: reasons.map(reason => t(`engines.mcp.reconnect.short.${reason}`)).join(', ') });
}

/** Label environment and header names by type. When blank is true include only fields needing reentry, otherwise only remaining fields. */
function valueNames(candidate: McpImportCandidate, blank: boolean): string[] {
  const blanks = new Set(candidate.blankNames ?? []);
  const pick = (name: string): boolean => blanks.has(name) === blank;
  const names = [
    ...candidate.envNames.filter(pick).map(name => t('engines.mcp.import.env', { name })),
    ...candidate.headerNames.filter(pick).map(name => t('engines.mcp.import.header', { name })),
  ];
  if (blank) {
    // Show names absent from both categories too.
    const known = new Set([...candidate.envNames, ...candidate.headerNames]);
    for (const name of blanks) if (!known.has(name)) names.push(name);
  }
  return names;
}

function sub(text: string, className = ''): HTMLElement {
  return node('span', `sp-ap-sub${className ? ` ${className}` : ''}`, text);
}

export function candidateRow(candidate: McpImportCandidate, options: CandidateRowOptions): HTMLLabelElement {
  const line = node('label', 'mcp-import-row');
  const check = node('input');
  check.type = 'checkbox';
  const blocked = Boolean(candidate.refused) || candidate.imported === true;
  check.checked = options.checked && !blocked;
  check.disabled = options.disabled || blocked;
  check.addEventListener('change', () => options.onToggle(check.checked));

  const meta = node('span', 'sp-ap-meta');
  const title = node('span', 'sp-ap-title', candidate.source.name);
  title.append(' ', node('span', 'sp-ap-badge', sourceName(candidate.source.kind)), ' ',
    node('span', 'sp-ap-badge', candidate.transport.kind === 'stdio' ? t('engines.mcp.transport.stdio') : t('engines.mcp.transport.http')));
  if (candidate.reconnect?.length) title.append(' ', node('span', 'sp-ap-badge', t('engines.mcp.import.reconnectTag')));
  meta.append(title);

  if (candidate.transport.kind === 'stdio') {
    // Wrap monospaced commands and arguments without truncation.
    // Omit empty rows for unreadable commands in refused entries.
    if (candidate.transport.command) meta.append(sub([candidate.transport.command, ...candidate.transport.args].join(' '), 'mcp-import-cmd'));
    if (candidate.transport.cwd) meta.append(sub(t('engines.mcp.import.cwd', { cwd: candidate.transport.cwd }), 'mcp-import-cmd'));
  } else meta.append(sub(candidate.transport.url, 'mcp-import-cmd'));
  if (candidate.source.path) meta.append(sub(t('engines.mcp.import.sourcePath', { path: candidate.source.path }), 'mcp-import-cmd'));

  // Imported entries require no selection. Skip repeated names, reasons and guidance.
  const fresh = !candidate.imported;
  const move = fresh ? valueNames(candidate, false) : [];
  if (move.length) meta.append(sub(t('engines.mcp.import.moveValues', { names: move.join(', ') })));
  const blank = fresh ? valueNames(candidate, true) : [];
  if (blank.length) meta.append(sub(t('engines.mcp.import.blankValues', { names: blank.join(', ') })));

  if (candidate.refused) meta.append(sub(t(`engines.mcp.import.refused.${candidate.refused}`), 'lair-setup-error'));
  if (candidate.imported) meta.append(sub(t('engines.mcp.import.alreadyDone')));
  if (fresh) for (const reason of candidate.reconnect ?? []) meta.append(sub(t(`engines.mcp.import.reconnect.${reason}`)));
  // Reserve warning colors for secrets. Project file guidance appears on every row.
  if (fresh) for (const note of candidate.notes ?? []) meta.append(sub(t(`engines.mcp.import.why.${note}`), note === 'arg-secret' ? 'lair-setup-error' : ''));
  if (candidate.conflict) {
    // Localize each conflict sentence and join with spaces. If any lookup fails, preserve the entire received message.
    const pieces = candidate.conflictI18n?.map(item => wireLocal(item, ''));
    meta.append(sub(pieces?.length && pieces.every(Boolean) ? pieces.join(' ') : candidate.conflict, 'lair-setup-error'));
  }
  line.append(check, meta);
  return line;
}
