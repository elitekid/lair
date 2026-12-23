import { t } from '../../shared/i18n/desktop-browser';
import { redactAgentText } from './net-redact';

/** Element details for step labels. Omit the name for secrets. */
export interface StepName { secret: boolean; role: string; text: string }

const STEP_ROLE: Record<string, string> = {
  button: 'button', link: 'link', textbox: 'field', searchbox: 'field', spinbutton: 'field', Date: 'field', DateTime: 'field', InputTime: 'field', combobox: 'select', checkbox: 'checkbox', radio: 'radio', switch: 'switch',
  menuitem: 'menu', menuitemcheckbox: 'menu', menuitemradio: 'menu', tab: 'tab', option: 'item', slider: 'slider', heading: 'heading', listbox: 'list', treeitem: 'item',
};
/** Collapse whitespace, mask runs of at least four digits and truncate to 40 characters. */
export const stepClean = (text: string): string => {
  const flat = redactAgentText(text).replace(/\s+/g, ' ').trim().replace(/\d{4,}/g, '••••'); // Mask account keys before truncation to avoid leaking partial matches.
  return flat.length > 40 ? `${flat.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')}…` : flat;
};
/** Label URL as host[:port]/path (60 characters), without scheme, credentials, query or hash. */
export function stepUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { return t('desktopBrowser.step.address'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol === 'about:' ? redactAgentText(`about:${url.pathname}`).slice(0, 60) : url.protocol.slice(0, -1);
  return redactAgentText(`${url.host}${url.pathname === '/' ? '' : url.pathname}`).slice(0, 60);
}
export function stepName(info: StepName | undefined, withRole: boolean): string | undefined {
  if (!info) return undefined;
  if (info.secret) return t('desktopBrowser.step.secretField');
  const text = stepClean(info.text);
  const role = t(`desktopBrowser.step.role.${STEP_ROLE[info.role] ?? 'element'}` as 'desktopBrowser.step.role.element');
  if (text) return withRole ? `${role} '${text}'` : `'${text}'`;
  return withRole ? role : undefined;
}
