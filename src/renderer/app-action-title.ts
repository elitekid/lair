// Readable action names and titles shared by approval cards, pending items and activity rows. Depending only on the dictionary avoids cycles with any view.
import type { Approval } from '../shared/contracts.js';
import { t } from '../shared/i18n/app-actions.js';

/** Look up a readable action name by full name then final kind. Return undefined if absent. */
export function appActionName(action: string): string | undefined {
  if (!action) return undefined;
  return t.plain(`appActions.name.${action}`) ?? t.plain(`appActions.name.${action.slice(action.lastIndexOf('.') + 1)}`) ?? undefined;
}

export function knownLabel(approval: Pick<Approval, 'appAction'>): string | undefined {
  return appActionName(approval.appAction?.action ?? '');
}

/**
 * Prefer the dictionary action name, then the first sentence of the app title excluding later AI instructions, then fixed fallback text.
 * The title previously exposed AI instructions about defaulting to the current chat when no target was specified.
 */
export function appActionTitle(approval: Pick<Approval, 'appAction'>): string {
  const planTitle = approval.appAction?.plan?.title?.trim();
  if (planTitle) return planTitle;
  const first = (approval.appAction?.title ?? '').split(/(?<=[.。])\s/)[0]?.trim();
  return knownLabel(approval) ?? (first || t('appActions.card.titleFallback'));
}
