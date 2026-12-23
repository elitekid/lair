// ID prefixes and display names for administrative holds.
/** Session slot prefix for worktree preparation. The worktree ID follows it to avoid session ID collisions. */
export const PREP_HOLD = 'prep:';
/** Session slot prefix for runs queued during a scheduled or active engine update. No hold is registered. */
export const ENGINE_UPDATE_HOLD = 'engine-update:';
/** Hold prefixes and task labels. Report prep: separately as worktree preparation. */
export const ADMIN_TASKS: Array<[string, string]> = [['restore:', '되돌리기'], ['branch:', '브랜치 작업'], ['merge:', '합치기·정리'], ['copy:', '격리 복사본 반영·정리']];
/** Separate localization key for each ADMIN_TASKS prefix. */
export const ADMIN_TASK_KEYS = { 'restore:': 'wireWork.wait.admin.restore', 'branch:': 'wireWork.wait.admin.branch', 'merge:': 'wireWork.wait.admin.merge', 'copy:': 'wireWork.wait.admin.copy' } as const;
