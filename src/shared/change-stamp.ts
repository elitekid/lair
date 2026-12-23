/** Change sequence types and data. Consumers decide how to interpret them. */

/** Runner ID and sequence number for change notifications. Compare sequences only within the same runner ID. */
export interface ChangeStamp { changeEpoch: string; changeSeq: number }

/**
 * 'list' affects only global lists. 'pane-sets' affects only the split pane set list, so only views showing sets reload.
 * 'settings' changes app preferences without affecting phone lists. Windows and web clients receive a normal global change.
 * 'schedules' affects only local task run history. Reload only schedule-list and open history views.
 * Older peers receive unscoped global changes and refresh everything.
 */
export type ChangeScope = 'list' | 'pane-sets' | 'schedules' | 'settings' | 'git';

/**
 * Optional response fields. changeSeq captures the sequence at read start and afterChangeSeq captures it after a mutation completes.
 * Older runners and peers omit these fields.
 */
export interface ChangeStamped { changeEpoch?: string; changeSeq?: number; afterChangeSeq?: number }

/**
 * Metadata mutations that include the resulting sequence (afterChangeSeq).
 * src/backend/service.ts persists changes, updates memory, calls changed() and returns state. With place, placeSessionFolder follows the same order for create-session-folder and set-session-folder-path.
 */
export const SESSION_EDIT_KINDS = ['rename-session', 'set-session-tag', 'move-session-folder', 'set-session-project', 'delete-session'] as const;
export type SessionEdit<T> = Extract<T, { kind: typeof SESSION_EDIT_KINDS[number] }>;
/** Local window transport unit. Validate each item as an AppRequest. */
export interface SessionEditsRequest<T> { kind: 'session-edits'; items: SessionEdit<T>[] }
export interface SessionEditResult extends ChangeStamped {
  ids: string[];
  failure?: { message: string; i18n?: import('./i18n/wire').WireText };
}

export const CHANGE_WAIT_KINDS: readonly string[] = ['set-file-favorite', 'file-favorite-seen', 'set-session-pinned', ...SESSION_EDIT_KINDS, 'session-edits',
  'create-session-folder', 'rename-session-folder', 'remove-session-folder', 'set-session-folder-path', 'reorder-session-folders'];
