// Collect HTTP(S) reply links into source buttons below the reply, leaving inline links intact.
import { syncChatFold } from './chat-folds.js';
import { t } from '../shared/i18n/reply-extras.js';
import { openLinkAnywhere } from './local-link.js';
import { toast } from './modals.js';
import { expandMemory, sourceActions } from './reply-extras-menu.js';

const VISIBLE = 3;

interface Source { url: string; name: string; host: string }

/** Read only a.md-link elements in the completed reply body once and deduplicate HTTP(S) links by URL. */
function collect(content: HTMLElement): Source[] {
  const seen = new Set<string>();
  const found: Source[] = [];
  for (const link of Array.from(content.querySelectorAll<HTMLAnchorElement>('a.md-link:not(.md-path)'))) {
    const href = (link.getAttribute('href') ?? '').trim();
    if (!/^https?:\/\//i.test(href) || seen.has(href)) continue;
    let host: string;
    try { host = new URL(href).hostname.replace(/^www\./i, ''); } catch { continue; }
    if (!host) continue;
    seen.add(href);
    const text = (link.textContent ?? '').replace(/\s+/g, ' ').trim();
    const bare = text.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
    found.push({ url: href, name: text && bare !== host.toLowerCase() && !/^https?:\/\//i.test(text) ? text : host, host });
  }
  return found;
}

function sourceButton(source: Source, content: HTMLElement): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'rx-src';
  button.title = source.url;
  button.setAttribute('aria-label', t('replyExtras.sources.openAria', { name: source.name }));
  const mark = document.createElement('span');
  mark.className = 'rx-src-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = Array.from(source.host)[0]?.toUpperCase() ?? '';
  const label = document.createElement('span');
  label.className = 'rx-src-name';
  label.textContent = source.name;
  button.append(mark, label);
  const open = () => openLinkAnywhere(source.url, { paneId: content.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId }, (message, link) => toast(message, link ? 10000 : 4000, undefined, undefined, link));
  button.addEventListener('click', open);
  sourceActions.set(button, { url: source.url, open });
  return button;
}

/** Preserve expanded sources across reply redraws by session and turn. */
const expanded = expandMemory(200);

/** memoryKey stores expansion state under the session ID and turn ID separated by a colon. */
export function replySources(content: HTMLElement, memoryKey: string): HTMLElement | null {
  const sources = collect(content);
  if (sources.length < 2) return null;
  const row = document.createElement('div');
  row.className = 'rx-sources';
  row.dataset.role = 'reply-sources';
  const label = document.createElement('span');
  label.className = 'rx-label';
  label.textContent = t('replyExtras.sources.label');
  row.append(label);
  row.append(...sources.slice(0, VISIBLE).map(source => sourceButton(source, content)));
  const restSources = sources.slice(VISIBLE);
  if (restSources.length) {
    // Defer hidden link buttons and listeners until more sources are requested.
    let rest: HTMLButtonElement[] | null = null;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'rx-more';
    const text = (open: boolean) => open ? t('replyExtras.sources.less') : t('replyExtras.sources.more', { n: restSources.length });
    const apply = (open: boolean) => {
      if (open && !rest) { rest = restSources.map(source => sourceButton(source, content)); more.before(...rest); }
      rest?.forEach(button => { button.hidden = !open; });
      syncChatFold(more, open, undefined, row);
      more.textContent = text(open);
    };
    more.addEventListener('click', () => {
      const open = more.getAttribute('aria-expanded') !== 'true';
      expanded.set(memoryKey, open);
      apply(open);
    });
    row.append(more);
    apply(expanded.get(memoryKey));
  }
  return row;
}
