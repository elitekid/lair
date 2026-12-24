import { join } from 'node:path';
import { defaultActions, searchFields, type AppActionEntry } from './app-action-catalog';
import type { EngineLanguage } from '../shared/engine-text';

const OTHER_CHANNEL_WINDOW = 8;
const OTHER_CHANNEL_LIMIT = 5;

type Catalog = readonly AppActionEntry[];
type NativeEntry = Omit<ReturnType<typeof searchFields>, 'keys'> & { keys: string; item: string; extra: string };
interface Search {
  find(query: string, channel: string, offset: number): string | null;
}
type SearchConstructor = new (entries: NativeEntry[], limit: number, bytes: number, otherWindow: number, otherLimit: number) => Search;
let NativeSearch: SearchConstructor | undefined;
/** Searches per rendered form and language. */
const searches = new WeakMap<Catalog, Map<string, Search>>();

/**
 * Prepare only the query language and receive results in one batch. Defaults and exact matches need no module or index.
 * An entry over the byte budget cannot start a page, so retry with entries rendered by renderShort to include at least one.
 */
export function searchActions(catalog: Catalog, query: string, channel: string, offset: number, language: EngineLanguage,
  render: (entry: AppActionEntry, language: EngineLanguage) => string, renderShort: typeof render, limit: number, bytes: number): string {
  NativeSearch ??= require(join(__dirname, '../documents/native', `action-search-${process.platform}-${process.arch}.node`)).Search as SearchConstructor;
  let prepared = searches.get(catalog);
  if (!prepared) searches.set(catalog, prepared = new Map());
  // NUL separates keys and N-API cannot carry unpaired surrogates. Neither occurs in the catalog, so U+FFFD misses the same way.
  const text = query.replace(/[\0\uD800-\uDFFF]/gu, '\uFFFD').toLowerCase();
  for (const [form, item] of [['full', render], ['short', renderShort]] as const) {
    let search = prepared.get(form + language);
    if (!search) {
      const rows = defaultActions(catalog).map(entry => {
        const fields = searchFields(entry);
        return { ...fields, keys: fields.keys.join('\0'), item: item(entry, language),
          extra: JSON.stringify({ channel: entry.channel, name: entry.name }) };
      });
      prepared.set(form + language, search = new NativeSearch(rows, limit, bytes, OTHER_CHANNEL_WINDOW, OTHER_CHANNEL_LIMIT));
    }
    const found = search.find(text, channel, Math.min(offset, catalog.length));
    if (found) return found;
  }
  throw new Error('No action entry fits the reply.');
}
