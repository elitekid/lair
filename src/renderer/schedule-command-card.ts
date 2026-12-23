// Command section above task details with copyable command text and a line for limits, retries and daily AI allowance.
// Commands are readable only locally. Leave the section empty when unavailable, such as on remote screens. Refetch only on updatedAt or actionRev changes.
import type { ScheduleView } from '../shared/schedules.js';
import type { TaskActionSettings } from '../shared/task-actions.js';
import { copyText } from './context-menu-open.js';
import { node } from './util.js';
import { t } from '../shared/i18n/work-panels.js';

interface Known { id: string; key: string; command: string; line: string }

let known: Known | null = null;
let asking = '';
/** Populate the most recently created section even if details rerender during the fetch. */
let latest: HTMLElement | null = null;
let latestKey = '';

const keyOf = (schedule: ScheduleView): string => `${schedule.id}|${schedule.updatedAt}|${schedule.script?.actionRev ?? ''}`;

function paint(box: HTMLElement, info: Known): void {
  const head = node('div', 'cron-cmd-head');
  const copy = node('button', 'cron-card-btn', t('workPanels.schedule.cmd.copy')) as HTMLButtonElement;
  copy.type = 'button';
  copy.addEventListener('click', () => copyText(info.command));
  head.append(node('div', 'cron-hist-label', t('workPanels.schedule.cmd.title')), copy);
  box.replaceChildren(head, node('pre', 'cron-cmd-code', info.command));
  if (info.line) box.append(node('div', 'cron-cmd-line', info.line));
}

const lineOf = (settings: TaskActionSettings): string => t('workPanels.schedule.cmd.limits', {
  idle: settings.idleSeconds, retry: settings.retryMax, delay: settings.retryDelaySeconds, ai: settings.aiDailyMax,
});

/** Top section of the read-only details card. Render cached data immediately for the same task and revision or fetch it first. */
export function commandCard(schedule: ScheduleView): HTMLElement {
  const box = node('div', 'cron-cmd');
  const key = keyOf(schedule);
  if (known?.key === key) { paint(box, known); return box; }
  latest = box;
  latestKey = key;
  if (asking === key) return box;
  asking = key;
  const scripted = Boolean(schedule.script);
  const request = scripted ? window.lair.request({ kind: 'task-action-get', id: schedule.id }) : window.lair.request({ kind: 'schedule-precheck-get', id: schedule.id });
  void request.then(result => {
    const found = scripted
      ? (result as unknown as { settings?: TaskActionSettings } | null)?.settings
      : (result as unknown as { local?: { command: string } } | null)?.local;
    if (!found?.command) return;
    known = { id: schedule.id, key, command: found.command, line: scripted ? lineOf(found as TaskActionSettings) : '' };
    if (latest && latestKey === key) paint(latest, known);
  }, () => undefined).finally(() => { if (asking === key) asking = ''; });
  return box;
}
