import { join } from 'node:path';
import { defaultActions, searchFields, type AppActionEntry } from './app-action-catalog';
import type { EngineLanguage } from '../shared/engine-text';

export const OTHER_CHANNEL_WINDOW = 8;
export const OTHER_CHANNEL_LIMIT = 5;

type Catalog = readonly AppActionEntry[];
const pair = (s: string, i: number) => s.charCodeAt(i) * 65536 + s.charCodeAt(i + 1);

function makeIndex(catalog: Catalog) {
  const postings = new Map<number, number[]>();
  const rows = [...catalog].sort((a, b) => a.name < b.name ? -1 : 1).map((entry, id) => {
    const { text, keys, desc } = searchFields(entry);
    const name = entry.name.toLowerCase();
    for (const field of [name, text, ...keys]) {
      for (let j = 0; j + 1 < field.length; j++) {
        const key = pair(field, j);
        let ids = postings.get(key);
        if (!ids) postings.set(key, ids = []);
        if (ids.at(-1) !== id) ids.push(id);
      }
    }
    return { entry, text, keys, desc, name, segments: name.split(/[.-]/) };
  });
  const all = rows.map((_, i) => i);
  const scores = new Uint32Array(rows.length);
  const whole = new Uint8Array(rows.length);
  const parts = new Uint16Array(rows.length);
  const hits = new Uint16Array(rows.length);
  function weigh(word: string, split: boolean) {
    let candidates = all;
    for (let j = 0; j + 1 < word.length; j++) {
      const ids = postings.get(pair(word, j));
      if (!ids) return;
      if (ids.length < candidates.length) candidates = ids;
    }
    for (const i of candidates) {
      const row = rows[i];
      let value = row.name.includes(word) ? row.segments.includes(word) ? 5 : 3 : 0;
      if (row.text.includes(word)) value += 2;
      if (row.keys.some(key => key.includes(word))) value++;
      if (!value) continue;
      if (split) { parts[i] += value; hits[i]++; }
      else whole[i] = value;
    }
  }
  return (tokens: string[]) => {
    const counted = new Set(tokens);
    scores.fill(0);
    for (const token of tokens) {
      whole.fill(0);
      weigh(token, false);
      // Count only the higher score for the original form or its component words. Exclude components counted in earlier tokens.
      const words = token.split('-').filter(word => word && !counted.has(word));
      if (words.length) {
        parts.fill(0);
        hits.fill(0);
        for (const word of words) {
          counted.add(word);
          weigh(word, true);
        }
      }
      for (let i = 0; i < rows.length; i++) {
        if (words.length && parts[i] > whole[i]) scores[i] += parts[i] + 3 * hits[i];
        else if (whole[i]) scores[i] += whole[i] + 3;
      }
    }
    const ranked = all.filter(i => scores[i]);
    for (const i of ranked) if (rows[i].desc) scores[i]++;
    ranked.sort((a, b) => scores[b] - scores[a]);
    return ranked.map(i => rows[i].entry);
  };
}

const indexes = new WeakMap<Catalog, ReturnType<typeof makeIndex>>();

export function rankActions(catalog: Catalog, query: string): readonly AppActionEntry[] {
  const tokens = query.toLowerCase().split(/[\s,.;:/·'"()]+/).filter(Boolean);
  if (!tokens.length) return defaultActions(catalog);
  let rank = indexes.get(catalog);
  if (!rank) indexes.set(catalog, rank = makeIndex(catalog));
  return rank(tokens);
}

type NativeEntry = Omit<ReturnType<typeof searchFields>, 'keys'> & { keys: string; item: string; extra: string };
interface Search {
  find(query: string, channel: string, offset: number): string | null;
}
type SearchConstructor = new (entries: NativeEntry[], limit: number, bytes: number, otherWindow: number, otherLimit: number) => Search;
let NativeSearch: SearchConstructor | null | undefined;
const searches = new WeakMap<Catalog, Map<EngineLanguage, Search | null>>();

/** Defaults and exact matches need no module or index. Prepare only the query language and receive results in one batch. */
export function nativeActionSearch(catalog: Catalog, query: string, channel: string, offset: number,
  language: EngineLanguage, render: (entry: AppActionEntry, language: EngineLanguage) => string, limit: number, bytes: number) {
  // Preserve unpaired surrogates during N-API string conversion. NUL separates keys.
  if (!query || /[\0\uD800-\uDFFF]/u.test(query)) return;
  let byLanguage = searches.get(catalog);
  if (!byLanguage) searches.set(catalog, byLanguage = new Map());
  let search = byLanguage.get(language);
  if (search === null || NativeSearch === null) return;
  try {
    if (!NativeSearch) {
      NativeSearch = null;
      NativeSearch = require(join(__dirname, '../documents/native', `action-search-${process.platform}-${process.arch}.node`)).Search;
      if (!NativeSearch) return;
    }
    if (!search) {
      const rows = defaultActions(catalog).map(entry => {
        const fields = searchFields(entry);
        return { ...fields, keys: fields.keys.join('\0'), item: render(entry, language),
          extra: JSON.stringify({ channel: entry.channel, name: entry.name }) };
      });
      search = new NativeSearch(rows, limit, bytes, OTHER_CHANNEL_WINDOW, OTHER_CHANNEL_LIMIT);
      byLanguage.set(language, search);
    }
    return search.find(query.toLowerCase(), channel, Math.min(offset, catalog.length));
  } catch {
    byLanguage.set(language, null);
    return;
  }
}
