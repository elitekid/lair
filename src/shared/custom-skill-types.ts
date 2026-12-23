// Record and list types for custom skills added directly to Lair.
// Re-exported by contracts.ts. Keep this module type-only.
import type { WireText } from './i18n/wire';

/** Registration scope defaults to project for older records. */
export type LairCustomSkillScope = 'global' | 'project';
/** Ownership metadata for one copy, including path, content hash and directory ID. */
export interface LairCustomSkillCopy { destPath: string; contentHash: string; directoryDev?: number; directoryIno?: number }
/** Custom skill registered in the lairCustomSkills app setting. The original path is never stored. */
export interface LairCustomSkillRecord {
  id: string;
  /** Defaults to project. 'global' covers every project and all Claude and Codex accounts. */
  scope?: LairCustomSkillScope;
  /** Project records only. Absent for global skills. */
  projectId?: string;
  folderName: string;
  displayName: string;
  enabled: boolean;
  registeredAt: string;
  /**
   * project stores copies in .claude/skills and .agents/skills under the project.
   * global uses the default Claude home for claude and $HOME/.agents/skills for codex.
   */
  engines: Partial<Record<'claude' | 'codex', LairCustomSkillCopy>>;
  /** Global only. Home copies keyed by additional or connected Claude account ID. */
  claudeAccountCopies?: Record<string, LairCustomSkillCopy>;
  /** Claude skillOverrides key from the frontmatter name. */
  claudeSkillKey?: string;
  /** Codex skills.config path (absolute SKILL.md path). */
  codexSkillPath?: string;
}
/** UI list without paths or hashes, grouped by scope. */
export interface LairCustomSkillSummary {
  id: string;
  displayName: string;
  folderName: string;
  engines: Array<'claude' | 'codex'>;
  enabled: boolean;
  scope: LairCustomSkillScope;
}
export interface LairCustomSkillsView {
  /** Project requested for this list. Omit for global entries only. */
  projectId?: string;
  skills: LairCustomSkillSummary[];
  /** Distinguish copies left behind on removal from full success. */
  copiesPreserved?: boolean;
  notice?: string;
  noticeI18n?: WireText;
}
