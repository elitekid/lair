// Pane set AI screen command handlers. See src/shared/screen-ai-commands.ts.
// Use one-based pane-set-list order. For listing and switching screen-commands.ts skips caller pane lookup so the caller can be outside the current set.
// Creation, rename and duplication preserve the active set. Switch separately via pane-set-switch. The change card confirms deletion so skip terminal confirmation.
import { t } from '../shared/i18n/app-actions.js';
import { hiddenPaneNotice } from './pane-hidden-notice.js';
import { paneGestureActive } from './pane-drag.js';
import {
  PANE_SETS_MAX, briefsOfSet, createSet, createSetFromProject, duplicateSet, keepManualLayout, layoutOfSet, listSets, paneKeysOfSet, removeSet, renameSet, reorderSet,
  resetAutoLayout, setCount, switchTo, type PaneBrief as SetPaneBrief, type SetBrief,
} from './pane-sets.js';
import { confirmedOutcome, keyedSet, layoutModeOfSet, paneSetDetail } from './screen-ai-pane-layout.js';
import { done, fail, invalid, isPreview, num, pageOffset, pagedData, previewDone, shown, str, type Failure, type Handler, st } from './screen-ai-result.js';
import { app } from './state.js';

/** Resolve a one-based set number. Explain failure for nonintegers or out-of-range values. */
function setAt(number: number | undefined): SetBrief | Failure {
  const found = number !== undefined && Number.isInteger(number) ? listSets()[number - 1] : undefined;
  return found ?? fail('failed', st('appActions.screen.setNumber'));
}

const isFailure = (value: SetBrief | Failure): value is Failure => 'ok' in value;

const LOOKUP = { lookupAction: 'screen.pane-set-list' };

/**
 * Rename, duplicate, move and delete require setKey from pane-set-list sets[].key or number.
 * If both are given require the same set to catch reordering since listing. A number alone uses current order.
 */
function chosenSet(args: Parameters<Handler>[0]): SetBrief | Failure {
  const number = num(args, 'number');
  if (args.setKey === undefined) {
    return number === undefined ? fail('failed', st('appActions.screen.setSelect'), LOOKUP) : setAt(number);
  }
  const setKey = str(args, 'setKey')?.trim();
  const found = setKey ? listSets().find(set => set.id === setKey) : undefined;
  if (!found || (number !== undefined && found.number !== number)) return fail('failed', st('appActions.screen.setKeyStale'), LOOKUP);
  return found;
}

/** Listed pane chat IDs use 'empty' for new panes without chats. Read only. Confirm closure by pane key via paneKeysOfSet. */
const markOf = (brief: SetPaneBrief): string => brief.sessionId ?? 'empty';

export const paneSetList: Handler = async (args, _pane, context) => {
  // With setKey return that set's layout, rev and pane states in detail.
  if (args.setKey !== undefined) return paneSetDetail(args, undefined, context);
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  // Page a few sets at a time and shorten pane titles to fit SCREEN_COMMAND_DATA_MAX_BYTES.
  // Set keys are stable IDs. Pane keys identify panes and contents. Pass setKey and paneKey to pane-close to target only that pane despite reordering.
  const sets = listSets().map(set => {
    const keys = paneKeysOfSet(set.id);
    const panes = briefsOfSet(set.id).map((brief, index) => ({ title: shown(brief.title, 24), session: markOf(brief), key: keys[index] ?? '' }));
    return { number: set.number, key: set.id, name: shown(set.name, 40), current: set.current, layoutMode: layoutModeOfSet(set.id), panes };
  });
  const page = pagedData('sets', sets, offset, { total: sets.length, max: PANE_SETS_MAX });
  return page ? done(page) : fail('failed', st('appActions.screen.readFailed'));
};

export const paneSetResetAutoLayout: Handler = async (args, _pane, context) => {
  const target = keyedSet(args);
  if (!target) return fail('failed', st('appActions.screen.layoutPair'));
  if ('ok' in target) return target;
  if (target.current && paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  const notice = target.current ? hiddenPaneNotice(context?.windowHidden) : undefined;
  if (args.enabled !== undefined && typeof args.enabled !== 'boolean') return invalid('enabled');
  const enabled = args.enabled !== false;
  if (!enabled) keepManualLayout(target.id);
  else if (!resetAutoLayout(target.id)) return fail('failed', st('appActions.screen.layoutStale'), LOOKUP);
  notice?.();
  const result = await confirmedOutcome(target.id, {}, context, enabled);
  if (!result.ok) return result;
  const id = result.data?.setKey;
  if (typeof id !== 'string' || !layoutOfSet(id)) return fail('failed', st('appActions.screen.layoutStale'), LOOKUP);
  const layoutMode = layoutModeOfSet(id);
  const data = { ...result.data, layoutMode };
  if (layoutMode !== (enabled ? 'auto' : 'manual')) return fail('failed', st('appActions.screen.layoutOverridden'), data);
  return done(data);
};

export const paneSetSwitch: Handler = async (args, _pane, context) => {
  const number = num(args, 'number');
  const name = str(args, 'name');
  if ((number === undefined) === (name === undefined)) return fail('failed', st('appActions.screen.setSwitchArgs'));
  let target: SetBrief | Failure;
  if (number !== undefined) target = setAt(number);
  else {
    const wanted = name!.trim().toLocaleLowerCase();
    const found = listSets().filter(set => set.name.trim().toLocaleLowerCase() === wanted);
    if (found.length !== 1) return fail('failed', st(found.length ? 'appActions.screen.setNameMany' : 'appActions.screen.setNameNone'));
    target = found[0];
  }
  if (isFailure(target)) return target;
  if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  const notice = hiddenPaneNotice(context?.windowHidden);
  if (!target.current && !switchTo(target.id, 'ai')) return fail('failed', st('appActions.screen.setSwitchFailed'));
  if (!target.current) notice?.('switch');
  return done({ number: target.number, name: shown(target.name, 80) });
};

export const paneSetCreate: Handler = async args => {
  const name = str(args, 'name');
  if (name === undefined || !name.trim()) return invalid('name');
  const projectId = str(args, 'projectId');
  if (projectId !== undefined && !app.snapshot?.projects.some(project => project.id === projectId)) return fail('failed', st('appActions.screen.setProjectNone'));
  if (setCount() >= PANE_SETS_MAX) return fail('failed', st('appActions.screen.setMax', { max: PANE_SETS_MAX }));
  const created = projectId !== undefined ? createSetFromProject(projectId, name) : createSet(name);
  if (!created) return fail('failed', st('appActions.screen.setCreateFailed'));
  return done({ number: created.number, name: shown(created.name, 80), panes: briefsOfSet(created.id).length });
};

export const paneSetRename: Handler = async args => {
  const target = chosenSet(args);
  if (isFailure(target)) return target;
  const name = str(args, 'name');
  if (name === undefined || !renameSet(target.id, name)) return invalid('name');
  return done({ number: target.number, setKey: target.id, name: shown(listSets()[target.number - 1]?.name ?? name, 80) });
};

export const paneSetDuplicate: Handler = async args => {
  const target = chosenSet(args);
  if (isFailure(target)) return target;
  if (setCount() >= PANE_SETS_MAX) return fail('failed', st('appActions.screen.setMax', { max: PANE_SETS_MAX }));
  const created = duplicateSet(target.id);
  if (!created) return fail('failed', st('appActions.screen.setCreateFailed'));
  return done({ number: created.number, setKey: created.id, name: shown(created.name, 80) });
};

export const paneSetMove: Handler = async args => {
  const target = chosenSet(args);
  if (isFailure(target)) return target;
  const to = num(args, 'to');
  if (to === undefined || !Number.isInteger(to) || to < 1 || to > setCount()) return fail('failed', st('appActions.screen.setMoveTo'));
  // Report successful no-op moves even though reorderSet returns false for unchanged positions.
  if (target.number !== to && !reorderSet(target.id, to - 1)) return fail('failed', st('appActions.screen.setMoveTo'));
  return done({ from: target.number, number: to, setKey: target.id, name: shown(target.name, 80) });
};

/**
 * Remember previewed deletion targets by number with their IDs and names. Preview and approved execution receive only numbers in separate calls,
 * so reordering can redirect a number. Keep separate entries by number to avoid overwriting concurrent pending approvals.
 * When remembered, delete only if the current numbered set matches the saved target. Clear the entry after use.
 * Direct execution with full permission and no preview deletes the current numbered set. Leftover canceled previews can only cause rejection on mismatch.
 * For setKey calls remember by stable ID and recheck target and name at execution.
 */
const previewedDelete = new Map<string, { id: string; name: string }>();

export const paneSetDelete: Handler = async (args, _pane, context) => {
  const target = chosenSet(args);
  if (isFailure(target)) return target;
  if (setCount() < 2) return fail('failed', st('appActions.screen.setLast'));
  // Include caller chat so another chat's card for the same set cannot overwrite the earlier confirmation name.
  const memory = `${context?.sessionId ?? ''}:${args.setKey !== undefined ? `key:${target.id}` : `number:${target.number}`}`;
  if (isPreview(args)) {
    // Discard entries for vanished sets to avoid accumulating rejected cards.
    const alive = new Set(listSets().map(set => set.id));
    for (const [key, held] of previewedDelete) if (!alive.has(held.id)) previewedDelete.delete(key);
    previewedDelete.set(memory, { id: target.id, name: target.name });
    const terminals = Object.values(layoutOfSet(target.id)?.panes ?? {}).filter(entry => entry.terminal).length;
    return previewDone(t('appActions.screen.setDeleteSummary', { number: target.number, name: shown(target.name, 60) })
      + (terminals ? t('appActions.screen.setDeleteTerminals', { n: terminals }) : ''));
  }
  const pinned = previewedDelete.get(memory);
  previewedDelete.delete(memory);
  if (pinned && (pinned.id !== target.id || pinned.name !== target.name)) return fail('failed', st('appActions.screen.setChanged'));
  // The change card confirms the action and warns that terminal panes will end.
  const result = await removeSet(target.id, { confirmed: true, endTerminals: true });
  if (result === 'last') return fail('failed', st('appActions.screen.setLast'));
  if (result !== 'ok') return fail('failed', st('appActions.screen.setNumber'));
  return done({ deleted: target.number, setKey: target.id, remaining: setCount() });
};
