import { currentSetId, setsSettled } from './pane-sets.js';
import { t } from '../shared/i18n/panes.js';
import { splitSizes, treeFingerprint } from '../logic/pane-layout-tree.js';
import { toast } from './modals.js';
import { app, flushPendingLayoutSave, hiddenMoveBefore, rememberHiddenMove } from './state.js';

type Kind = 'changed' | 'switch' | 'solo';
const messages = new Set<Kind>();
let undo: ReturnType<typeof rememberHiddenMove>;
let noticeOnly = false;
let returnCheckQueued = false;

export async function settlePaneMove(id: string): Promise<boolean> {
  flushPendingLayoutSave();
  if (!id) return !currentSetId();
  const result = await setsSettled(3000, id);
  return result.state !== 'late' && result.setId === id && currentSetId() === id;
}

function onVisible(): void {
  if (!messages.size || document.hidden || !document.hasFocus()) return;
  document.removeEventListener('visibilitychange', onVisible);
  window.removeEventListener('focus', onVisible);
  const action = undo;
  const message = [...messages].map(kind => t(`panes.hidden.${kind}`)).join(' ');
  messages.clear();
  undo = undefined;
  noticeOnly = false;
  toast(message, 8000, undefined, action?.available() ? {
    label: t('panes.dock.undo'),
    run: async () => {
      const restored = await action.run(settlePaneMove);
      if (!restored) toast(t('panes.dock.undoChanged'), 4000);
    },
  } : undefined);
}

/** Prepare immediately before the change and finish synchronously just after applying it. */
export function hiddenPaneNotice(receivedHidden?: boolean) {
  if (!receivedHidden && !document.hidden) return undefined;
  const before = app.tree;
  const start = messages.size ? hiddenMoveBefore(before) : before;
  return (kind: Kind = 'changed', contentsChanged = false) => {
    if (kind === 'changed' && !contentsChanged) {
      const after = app.tree;
      if (before === after) return;
      if (before && after && treeFingerprint(before) === treeFingerprint(after)) {
        const sizes = splitSizes(after);
        if (splitSizes(before).every((size, i) => size === sizes[i])) return;
      }
    }
    if (kind !== 'changed' || contentsChanged) noticeOnly = true;
    undo = rememberHiddenMove(noticeOnly ? null : start);
    if (!undo) noticeOnly = true;
    if (!messages.size) {
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onVisible);
    }
    messages.add(kind);
    if (!returnCheckQueued && !document.hidden && document.hasFocus()) {
      returnCheckQueued = true;
      queueMicrotask(() => {
        returnCheckQueued = false;
        onVisible();
      });
    }
  };
}
