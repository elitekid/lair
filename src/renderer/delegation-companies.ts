// Recipient companies named in delegation consent, shared by the settings dialog and the first-run board.
import { isPublicEngine } from '../logic/engines.js';
import { ENGINE_LABELS, type EngineId } from '../shared/contracts.js';
import { t as shellText } from '../shared/i18n/shell.js';

/** Recipient companies by engine for delegation confirmation in display order. Omit OpenCode because its recipient depends on the provider. */
const ENGINE_COMPANIES: Record<Exclude<EngineId, 'opencode'>, string> = { claude: 'Anthropic', codex: 'OpenAI', agy: 'Google', gemini: 'Google', grok: 'xAI', copilot: 'GitHub', cursor: 'Anysphere', kiro: 'AWS', qwen: 'Alibaba Cloud' };

/** Group engines by recipient in ENGINE_COMPANIES order, such as Google (Antigravity and Gemini CLI). */
export function delegationCompanies(): string {
  const groups = new Map<string, string[]>();
  for (const [engine, company] of Object.entries(ENGINE_COMPANIES) as Array<[EngineId, string]>) {
    if (!isPublicEngine(engine)) continue;
    groups.set(company, [...groups.get(company) ?? [], ENGINE_LABELS[engine]]);
  }
  return [...groups].map(([company, engines]) => shellText('shell.delegationDialog.company', { company, engines: engines.join('·') })).join(', ');
}
