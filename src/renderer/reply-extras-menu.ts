// Context menus for source buttons and mail cards below replies offer only existing copy and open-original actions.
import { registerContextMenu } from './context-menu.js';
import { toast } from './modals.js';
import { t } from '../shared/i18n/reply-extras.js';

export interface SourceActions { url: string; open: () => void }
export interface MailActions { copyBody: () => void; copySubject: () => void }

export const sourceActions = new WeakMap<Element, SourceActions>();
export const mailActions = new WeakMap<Element, MailActions>();

/**
 * Remember More expansion by session:turn across reply redraws. Evict oldest entries first above the limit.
 * Module-local Map without timers or subscriptions.
 */
export function expandMemory(limit: number): { get(key: string): boolean; set(key: string, open: boolean): void } {
  const opened = new Set<string>();
  return {
    get: key => opened.has(key),
    set(key, open) {
      opened.delete(key);
      if (!open) return;
      opened.add(key);
      if (opened.size > limit) opened.delete(opened.values().next().value!);
    },
  };
}

/** Copy text and briefly notify the user of the result. */
export function copyReplyText(text: string): void {
  const done = () => toast(t('replyExtras.mail.copied'), 2000);
  const fail = () => toast(t('replyExtras.mail.copyFailed'), 4000);
  try {
    void navigator.clipboard.writeText(text).then(done, fail);
  } catch { fail(); }
}

registerContextMenu({
  selector: '.rx-src',
  longPress: true,
  build: el => {
    const actions = sourceActions.get(el);
    if (!actions) return null;
    return [[
      { label: t('replyExtras.sources.menu.copyUrl'), run: () => copyReplyText(actions.url) },
      { label: t('replyExtras.sources.menu.open'), run: actions.open },
    ]];
  },
});

registerContextMenu({
  selector: '.rx-mail',
  longPress: true,
  build: el => {
    const actions = mailActions.get(el);
    if (!actions) return null;
    return [[
      { label: t('replyExtras.mail.copyBody'), run: actions.copyBody },
      { label: t('replyExtras.mail.copySubject'), run: actions.copySubject },
    ]];
  },
});
