// Single keys after the pane leader, shared by hints, overview and settings. Import only translations and effective key lookup to avoid cycles.
import { t } from '../shared/i18n/keyboard.js';
import type { LeaderSetCommand } from '../shared/keybindings.js';
import { leaderTokenLabel } from '../logic/keybindings.js';
import { leaderKeyOf } from './keybindings.js';

/** A command marks a configurable set action whose key is the effective leader binding. */
export interface LeaderRow { keys: readonly string[]; label: string; command?: LeaderSetCommand }

const setRow = (command: LeaderSetCommand, label: string): LeaderRow => ({ keys: [leaderTokenLabel(leaderKeyOf(command))], label, command });

/** Read letters via e.code across layouts including Korean. S splits and D selects pane 13. Show configured bindings for all five set actions. */
export function leaderRows(layoutFocus = true): LeaderRow[] {
  return [
    ...(layoutFocus ? [
      { keys: ['←↑↓→', 'H J K L'], label: t('keyboard.leader.move') },
      { keys: ['Shift+←↑↓→', 'Shift+H J K L'], label: t('keyboard.leader.swap') },
    ] : []),
    { keys: ['1–9', 'A–G'], label: t('keyboard.leader.nth') },
    ...(layoutFocus ? [{ keys: ['Z'], label: t('keyboard.leader.zoom') }] : []),
    { keys: [';'], label: t('keyboard.leader.last') },
    { keys: ['X'], label: t('keyboard.leader.close') },
    ...(layoutFocus ? [
      { keys: ['S'], label: t('keyboard.leader.split') },
      { keys: ['Shift+S'], label: t('keyboard.leader.splitDown') },
    ] : []),
    { keys: ['='], label: t('keyboard.leader.equalize') },
    setRow('pane-sets', t('keyboard.leader.sets')),
    setRow('pane-set-next', t('keyboard.leader.setNext')),
    setRow('pane-set-prev', t('keyboard.leader.setPrev')),
    setRow('pane-set-last', t('keyboard.leader.setLast')),
    setRow('pane-set-new', t('keyboard.leader.setNew')),
    setRow('pane-set-move-left', t('keyboard.leader.setMoveLeft')),
    setRow('pane-set-move-right', t('keyboard.leader.setMoveRight')),
    { keys: ['?', '/'], label: t('keyboard.leader.help') },
    { keys: ['Esc'], label: t('keyboard.leader.cancel') },
  ];
}
