// Append a project rule from a memory candidate to workspace AGENTS.md or CLAUDE.md as fallback, independent of Git. If neither exists, omit file so the caller uses project memory.
// Reject unwritable targets and paths resolving outside the workspace. Check version before replacing and return stale without writing on concurrent changes.
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { wire, wireOf, type WireText } from '../shared/i18n/wire';
import type { FileAccess } from './files';
import { within } from './workspace';

export type CandidateRuleResult =
  | { ok: true; file?: 'AGENTS.md' | 'CLAUDE.md' }
  | { ok: false; code: 'invalid' | 'stale'; error: string; errorI18n: WireText };

const NAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

export function createCandidateRuleWriter(deps: {
  files: Pick<FileAccess, 'readRuleTarget' | 'replaceRuleFile'>;
  /** Return the validated real workspace path via checkedProject. Throw if unusable. */
  checkedProject(path: string, name?: string): string;
}) {
  const invalid = (error: string, errorI18n: WireText): CandidateRuleResult => ({ ok: false, code: 'invalid', error, errorI18n });

  async function appendRule(folderPath: string, text: string, allowed: (path: string) => boolean): Promise<CandidateRuleResult> {
    let folder: string;
    try { folder = deps.checkedProject(folderPath, /* i18n-keep: fallback for clients without errorI18n */ '작업 폴더'); }
    catch (error) {
      return invalid(error instanceof Error ? error.message : String(error), wireOf(error) ?? wire('wireWork.rules.projectNotFound'));
    }
    const line = `- ${text}`;
    try {
      for (const name of NAMES) {
        const path = join(folder, name);
        if (!allowed(path)) continue;
        const read = await deps.files.readRuleTarget(path);
        if (!read.exists || !allowed(read.realPath)) continue;
        if (read.problem) return invalid(read.problem, read.problemI18n ?? wire('wireWork.rules.targetNotUtf8'));
        return await write(folder, name, read.realPath, read.version!, line);
      }
      return { ok: true };
    } catch (error) {
      const i18n = wireOf(error);
      return invalid(error instanceof Error ? error.message : String(error), i18n ?? wire('wireWork.rules.targetNoFolder'));
    }
  }

  async function write(folder: string, name: typeof NAMES[number], realPath: string, version: string, line: string): Promise<CandidateRuleResult> {
    if (!within(folder, realPath)) return invalid(/* i18n-keep: fallback for clients without errorI18n */ '작업 폴더 밖 파일을 가리키는 링크라 고치지 않아.', wire('wireWork.rules.lockOutsideProject'));
    if (!await access(realPath, constants.W_OK).then(() => true, () => false)) return invalid(/* i18n-keep: fallback for clients without errorI18n */ '쓰기 권한이 없는 파일이라 고치지 않았어.', wire('wireWork.edit.noWrite'));
    const result = await deps.files.replaceRuleFile(realPath, version, (before, bytes) => {
      const eol = before.includes('\r\n') ? '\r\n' : '\n';
      const gap = before === '' || before.endsWith('\n') ? '' : eol;
      return Buffer.concat([bytes, Buffer.from(`${gap}${line}${eol}`, 'utf8')]);
    });
    return result.conflict ? stale() : { ok: true, file: name };
  }

  const stale = (): CandidateRuleResult => ({ ok: false, code: 'stale', error: /* i18n-keep: fallback for clients without errorI18n */ '그사이 규칙 파일이 바뀌었어. 규칙에 넣지 않았으니 다시 눌러 줘.', errorI18n: wire('wireWork.memory.ruleStale') });

  return { appendRule };
}
