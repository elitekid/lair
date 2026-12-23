import { t } from '../../shared/i18n/desktop-browser';
import { PREVIEW_WIDTHS } from '../../shared/preview-tab';
import type { BrowserAction, BrowserResult } from '../../shared/preview-agent';
import { normalizeAddress } from './address';
import { parseKey } from './keys';
import { stepName, stepUrl, type StepName } from './step-label-text';

/** Step label body by action kind. The caller handles download suffixes, secret masking and truncation. */
export function stepOpLabel(action: BrowserAction, note: { name?: StepName; name2?: StepName }, value: BrowserResult): string {
  const name = stepName(note.name, true);
  const join = (head: string, tail: string | undefined): string => tail ? `${head} · ${tail}` : head;
  const coord = (n: unknown): string => typeof n === 'number' && Number.isFinite(n) ? String(Math.round(n)) : '?';
  let label: string;
  switch (action.op) {
    case 'click': {
      const head = action.double ? t('desktopBrowser.step.doubleClick') : action.button === 'right' ? t('desktopBrowser.step.rightClick') : t('desktopBrowser.step.click');
      label = action.x !== undefined || action.y !== undefined ? t('desktopBrowser.step.clickAt', { head, x: coord(action.x), y: coord(action.y) }) : join(head, name);
      break;
    }
    case 'hover': label = join(t('desktopBrowser.step.hover'), name); break;
    case 'type': {
      const length = Array.from(typeof action.text === 'string' ? action.text : '').length;
      label = note.name?.secret ? t('desktopBrowser.step.typeSecret') : t('desktopBrowser.step.type', { name: name ?? t('desktopBrowser.step.typeFallback'), length });
      break;
    }
    case 'fill': label = t('desktopBrowser.step.fill', { count: Array.isArray(action.fields) ? action.fields.length : 0 }); break;
    case 'press': {
      const keyLabel = parseKey(String(action.key ?? ''), process.platform === 'darwin')?.label;
      label = keyLabel ? t('desktopBrowser.step.key', { key: keyLabel }) : t('desktopBrowser.step.charKey');
      break;
    }
    case 'scroll': {
      const direction = action.direction === 'up' ? t('desktopBrowser.step.scrollUp') : action.direction === 'down' ? t('desktopBrowser.step.scrollDown') : action.direction === 'left' ? t('desktopBrowser.step.scrollLeft') : action.direction === 'right' ? t('desktopBrowser.step.scrollRight') : '';
      const pages = Math.min(10, Math.max(0.1, typeof action.pages === 'number' && Number.isFinite(action.pages) ? action.pages : 1));
      label = direction ? join(t('desktopBrowser.step.scrollPages', { direction, pages }), name) : join(t('desktopBrowser.step.scroll'), name);
      break;
    }
    case 'drag': {
      const from = stepName(note.name, false);
      const to = stepName(note.name2, false);
      label = from && to ? t('desktopBrowser.step.dragBetween', { from, to }) : t('desktopBrowser.step.drag');
      break;
    }
    case 'upload': label = t('desktopBrowser.step.upload', { count: Array.isArray(action.files) ? action.files.length : 0 }); break;
    case 'dialog': label = t('desktopBrowser.step.dialog', { answer: action.accept ? t('desktopBrowser.step.dialogOk') : t('desktopBrowser.step.dialogCancel') }); break;
    case 'resize': label = t('desktopBrowser.step.resize', { width: action.width === 'desktop' ? `${PREVIEW_WIDTHS.desktop}px` : action.width === 'phone' ? t('desktopBrowser.step.widthPhone') : action.width === 'tablet' ? t('desktopBrowser.step.widthTablet') : t('desktopBrowser.step.widthFull') }); break;
    case 'navigate': {
      if (action.url !== undefined) {
        let shown = t('desktopBrowser.step.address');
        try { shown = stepUrl(normalizeAddress(action.url)); } catch { /* Fall back to generic text for invalid URLs. */ }
        label = t('desktopBrowser.step.navigate', { address: shown });
      } else label = action.action === 'back' ? t('desktopBrowser.step.back') : action.action === 'forward' ? t('desktopBrowser.step.forward') : t('desktopBrowser.step.reload');
      break;
    }
    case 'open': label = t('desktopBrowser.step.open', { address: stepUrl(value.page?.url ?? value.url ?? '') }); break;
    case 'evaluate': label = t('desktopBrowser.step.evaluate', { length: typeof action.expression === 'string' ? action.expression.length : 0 }); break;
    case 'close': label = t('desktopBrowser.step.close'); break;
    case 'screenshot': label = t('desktopBrowser.step.screenshot'); break;
    default: label = action.op;
  }
  return label;
}
