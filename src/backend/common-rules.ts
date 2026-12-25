// Preserve the BOM, line endings and everything outside the block.
import { agentTools } from './agent-tools-native';
import { COMMON_MEMORY_LIMITS, memoryChars } from '../shared/common-memory';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

export const RULES_END = '<!-- lair:rules:end -->';
/** Common rules text limit, matching the default limit for combined AGENTS.md files in Codex. */
export const COMMON_RULES_LIMIT = 32 * 1024;

/** Whether rules exceed the limits of the memory list they are stored in: one item, or all items of one project or of no project. */
export function rulesOverLimit(blocks: ReadonlyArray<{ text: string; projectId?: string }>): boolean {
  const totals = new Map<string | undefined, number>();
  return blocks.some(({ text, projectId }) => {
    const size = memoryChars(text);
    const total = (totals.get(projectId) ?? 0) + size;
    totals.set(projectId, total);
    return size > COMMON_MEMORY_LIMITS.item || total > COMMON_MEMORY_LIMITS.scope;
  });
}

export function normalizeBody(body: string): string {
  return agentTools().normalizeBody(body);
}

export interface RulesBlock { startLine: number; endLine: number; body: string }

function blockError(code: number): { error: string; errorI18n: WireText } | undefined {
  if (code === 1) return { error: /* i18n-keep: Fallback for older clients without errorI18n support */ '공통 규칙 구역이 둘 이상이야.', errorI18n: wire('wireWork.rules.blockMultiple') };
  if (code === 2) return { error: /* i18n-keep: Fallback for older clients without errorI18n support */ '공통 규칙 구역이 끝나기 전에 다른 구역이 시작돼.', errorI18n: wire('wireWork.rules.blockNested') };
  if (code === 3) return { error: /* i18n-keep: Fallback for older clients without errorI18n support */ '공통 규칙 구역의 끝 표식이 없어.', errorI18n: wire('wireWork.rules.blockNoEnd') };
  return undefined;
}

/** Find the block. Omit block if absent and return an error for multiple blocks or a missing end marker. */
export function findBlock(text: string): { block?: RulesBlock; error?: string; errorI18n?: WireText } {
  if (!text.includes('lair:rules:start')) return {};
  const { code, startLine, endLine, body } = agentTools().rulesFind(text);
  return blockError(code) ?? (startLine < 0 ? {} : { block: { startLine, endLine, body } });
}

/** Remove the block and one following blank line. Return the original text if absent. */
export function removeBlock(text: string): string {
  if (!text.includes('lair:rules:start')) return text;
  const found = agentTools().rulesRemove(text);
  const failed = blockError(found.code);
  if (failed) throw new WireError(failed.errorI18n, failed.error);
  return found.code < 0 ? text : found.text;
}
