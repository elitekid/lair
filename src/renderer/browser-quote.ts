// Format browser text as a quote block for the composer.
// Treat page text as external data. Follow github-issues.ts quoteBlock with a browser-specific source header, an instruction disclaimer and "> " prefixes.
import type { PreviewConsoleEntry, PreviewPick, PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();
/** Console text limit of 4 KB. */
export const CONSOLE_MAX = 4096;
/** Computed CSS entries per line. */
const STYLES_PER_LINE = 4;

const stamp = (at: number) => new Date(at).toLocaleString();

/** Quote block with header, instruction disclaimer and "> " before each line. */
export function browserQuote(head: string, lines: string[]): string {
  return [head, t('browser.quote.note'), ...lines.flatMap(line => line.replace(/\r\n?/g, '\n').split('\n')).map(line => `> ${line}`.trimEnd())].join('\n');
}

/** One picked element with an optional note above the quote. */
export function pickBlock(pick: PreviewPick, note: string): string {
  const head = t('browser.quote.pickHead', { url: oneLine(pick.url) || t('browser.quote.noUrl'), time: stamp(pick.at) });
  const lines = [t('browser.quote.selector', { value: oneLine(pick.selector) }), t('browser.quote.tagText', { value: `<${pick.tag}>${pick.text ? ` ${oneLine(pick.text)}` : ''}` })];
  if (pick.component) lines.push(t('browser.quote.component', { value: `${oneLine(pick.component)}${pick.source ? ` (${oneLine(pick.source)})` : ''}` }));
  else if (pick.source) lines.push(t('browser.quote.source', { value: oneLine(pick.source) }));
  const { x, y, width, height } = pick.rect;
  lines.push(t('browser.quote.size', { w: Math.round(width), h: Math.round(height), x: Math.round(x), y: Math.round(y) }));
  const styles = Object.entries(pick.styles).map(([name, value]) => `${name}: ${oneLine(value)}`);
  for (let at = 0; at < styles.length; at += STYLES_PER_LINE) lines.push(`${at ? '' : t('browser.quote.css')}${styles.slice(at, at + STYLES_PER_LINE).join('; ')}`);
  if (pick.html) lines.push('HTML:', ...pick.html.split(/\r\n?|\n/));
  const block = browserQuote(head, lines);
  const memo = oneLine(note);
  return memo ? `${memo}\n${block}` : block;
}

/** Join elements with blank lines. */
export function picksText(items: Array<{ pick: PreviewPick; note: string }>): string {
  return items.map(item => pickBlock(item.pick, item.note)).join('\n\n');
}

/** Markdown for one annotation chip. Put pickBlock under each numbered element heading, redact URLs and keep user notes separate in composer text. */
export function pickNotesMarkdown(items: PreviewPick[]): string {
  return items.map((pick, index) => `${t('browser.quote.pickItem', { n: index + 1 })}\n${pickBlock({ ...pick, url: redactUrls(pick.url) }, '')}`).join('\n\n');
}

/** One numbered composer line per element with a note, or an empty string if none. */
export function pickMemoLines(items: Array<{ note: string }>): string {
  return items.map((item, index) => {
    const memo = oneLine(item.note);
    return memo ? t('browser.quote.pickMemoLine', { n: index + 1, memo }) : '';
  }).filter(Boolean).join('\n');
}

/** Short selection for direct insertion with "> " lines and a source line. Pass url through redactUrls first. */
export function selectionInline(text: string, url: string, title: string): string {
  const quoted = text.replace(/\r\n?/g, '\n').split('\n').map(line => `> ${line}`.trimEnd());
  const from = [oneLine(title), url].filter(Boolean).join(' · ');
  return [...quoted, t('browser.quote.selectionFrom', { from })].join('\n');
}

/** Markdown for a long selection chip includes URL, title, time and quote. Pass url through redactUrls first. */
export function selectionMarkdown(text: string, url: string, title: string, at = Date.now()): string {
  const head = `${t('browser.quote.selectionHead', { url, time: stamp(at) })}\n${t('browser.quote.pageTitle', { title: oneLine(title) || t('browser.quote.noTitle') })}`;
  return browserQuote(head, [text]);
}

/** Tab URL with potential secrets masked for quote headers. */
export function quoteSource(tab: Pick<PreviewTab, 'url'>): string {
  return redactUrls(tab.url);
}

/** Prefer source data with linked account keys masked by desktop over tab URL and title. The renderer lacks those keys. */
export function withQuoteSource<T extends Pick<PreviewTab, 'url' | 'title'>>(tab: T | undefined, source?: { url: string; title: string }): T | undefined {
  return tab && source ? { ...tab, ...source } : tab;
}

const SECRET_QUERY =/^(.*(token|key|secret|passw|auth|sig|session|code|jwt|cred).*)$/i;

/** Strip URL credentials (user:pass@) and mask query values with sensitive names. Leave unparseable text unchanged. */
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)]+/gi, raw => {
    try {
      const url = new URL(raw);
      url.username = '';
      url.password = '';
      // URL matching stops before the desktop redaction marker's opening angle bracket. Keep empty values to avoid double masking.
      for (const name of Array.from(url.searchParams.keys())) if (SECRET_QUERY.test(name) && url.searchParams.get(name)) url.searchParams.set(name, '***');
      // Also mask fragment secrets (#access_token=...). After a route (#/route?x=1), parse only what follows '?' as parameters.
      if (url.hash.includes('=')) {
        const body = url.hash.slice(1);
        const cut = body.indexOf('?') + 1;
        const params = new URLSearchParams(body.slice(cut));
        let changed = false;
        for (const name of Array.from(params.keys())) if (SECRET_QUERY.test(name) && params.get(name)) { params.set(name, '***'); changed = true; }
        if (changed) url.hash = `${body.slice(0, cut)}${params.toString()}`;
      }
      return url.toString();
    } catch { return raw; }
  });
}

const LEVEL_KEYS = { error: 'browser.quote.level.error', warning: 'browser.quote.level.warning', exception: 'browser.quote.level.exception', network: 'browser.quote.level.network' } as const;

/** Format a console entry as "[error] text (URL:line)". */
function consoleLine(entry: PreviewConsoleEntry): string {
  const where = entry.url ? ` (${entry.url}${entry.line ? `:${entry.line}` : ''})` : '';
  return redactUrls(`[${t(LEVEL_KEYS[entry.level])}] ${oneLine(entry.text)}${where}`);
}

/** Maximum length of a diagnostic line. */
const DIAG_LINE_MAX = 300;
const diagLine = (text: string) => {
  const line = oneLine(text);
  return line.length > DIAG_LINE_MAX ? `${line.slice(0, DIAG_LINE_MAX).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
};

/** Diagnostic section inputs omit disabled items. A null list indicates a failed read. */
export interface DiagnosticsData {
  at: number;
  errors?: PreviewConsoleEntry[] | null;
  failed?: PreviewConsoleEntry[] | null;
  page?: { url: string; width?: number; zoom?: number; stage: { w: number; h: number } | null };
}

/** Append the diagnostics section including leading blank lines, or nothing if disabled. Wrap external page text in browserQuote. */
export function diagnosticsSection(data: DiagnosticsData): string {
  const lines: string[] = [];
  const list = (label: string, entries: PreviewConsoleEntry[] | null | undefined) => {
    if (entries === undefined) return;
    lines.push(label);
    if (entries === null) lines.push(`  ${t('browser.quote.diagReadFail')}`);
    else if (!entries.length) lines.push(`  ${t('browser.quote.diagNone')}`);
    else for (const entry of entries) lines.push(`  ${diagLine(consoleLine(entry))}`);
  };
  list(t('browser.quote.diagErrors'), data.errors);
  list(t('browser.quote.diagFailed'), data.failed);
  const { page } = data;
  if (page) {
    lines.push(diagLine(t('browser.quote.diagPage', { value: redactUrls(page.url) || t('browser.quote.noUrl') })));
    lines.push(t('browser.quote.diagWidth', { value: page.width ? `${Math.round(page.width)}px` : t('browser.quote.diagFull') }));
    lines.push(t('browser.quote.diagZoom', { value: `${Math.round((page.zoom ?? 1) * 100)}%` }));
    if (page.stage) lines.push(t('browser.quote.diagStage', { w: page.stage.w, h: page.stage.h }));
  }
  if (!lines.length) return '';
  return `\n\n${t('browser.quote.diagTitle')}\n${browserQuote(t('browser.quote.diagHead', { time: stamp(data.at) }), lines)}`;
}

/** Trim console text from the front above 4 KB and prepend the omitted character count. */
export function consoleText(url: string, entries: PreviewConsoleEntry[], at = Date.now()): string {
  const head = t('browser.quote.consoleHead', { url: redactUrls(oneLine(url)) || t('browser.quote.noUrl'), time: stamp(at) });
  const body = entries.map(consoleLine).join('\n');
  if (body.length <= CONSOLE_MAX) return browserQuote(head, [body]);
  let tail = body.slice(body.length - CONSOLE_MAX).replace(/^[\uDC00-\uDFFF]/, '');
  // Start at the next line to avoid a partial line.
  const nl = tail.indexOf('\n');
  if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1);
  return browserQuote(head, [t('browser.quote.omitted', { n: body.length - tail.length }), tail]);
}
