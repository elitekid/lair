/**
 * Validate and rewrite SVG text for imported icons.
 * A small dependency-free parser reads only tags and attributes. Reject the entire icon as bad-svg for any unlisted element or attribute without attempting repairs.
 * Check paths, nesting depth and attributes while parsing. Validate the full set against the UI rules on save.
 */
import type { IconBatch, IconDocument, IconTag, PathReader } from '../../logic/icon-pack';
import { requireAssets } from '../assets-native';
import { readIconTags, warmPathReader } from '../../logic/icon-pack';
import { THEME_LIMITS, type ThemeIcon, type ThemeIconEl } from '../../shared/theme-catalog';

type IconCode = 'unknown-icon' | 'bad-svg' | 'too-large';
export type ImportedIcon = Omit<ThemeIcon, 'src'>;
export type IconImportResult =
  | { icons: Record<string, ImportedIcon>; rejected: Array<{ key: string; code: IconCode; note?: string }> }
  | { code: 'bad-request' | 'too-large' | 'bad-svg' };

const REJECTED_MAX = 200;
const YIELD_EVERY = 32;

/** note identifies the rejected attribute or element (attr:name, el:name) for users and AI. */
class Refusal {
  readonly code: 'bad-svg' | 'too-large';
  readonly note?: string;
  constructor(code: 'bad-svg' | 'too-large', note?: string) { this.code = code; this.note = note; }
}

type Fail = IconBatch['fails'][number];
const FAIL_CODES = ['bad-svg', 'bad-svg', 'too-large'] as const;

// The root name consists of four validated numbers. Path-only arrays start with the same string.
// Cache paths validated by Pruv so later icon set checks can skip resubmitting the same text.
function readSvg(document: IconDocument, cache: Map<string, boolean>, fail?: Fail): ImportedIcon | Refusal {
  if (fail) {
    // Keep style keys after attr: limited to 40 UTF-16 code units.
    const note = fail.note.slice(0, 45);
    return new Refusal(FAIL_CODES[fail.code], note || undefined);
  }
  if (!document) return new Refusal('bad-svg');
  const box = (text: string) => text.split(' ').map(Number) as ImportedIcon['vb'];
  if (typeof document[0] === 'string') {
    const [view, ...paths] = document as string[];
    for (const d of paths) cache.set(d, true);
    return { vb: box(view), root: {}, els: paths.map(d => ({ t: 'path', a: { d } })) };
  }
  const tags = document as IconTag[];
  const attrs = (tag: IconTag) => Object.fromEntries(tag.attrs.map(({ name, value }) => [name, value]));
  const els: ThemeIconEl[] = [];
  const nodes: ThemeIconEl[] = [];
  for (let i = 1; i < tags.length; i++) {
    const tag = tags[i];
    const el = { t: tag.name, a: attrs(tag) };
    if (el.a.d !== undefined) cache.set(el.a.d, true);
    nodes[i] = el;
    if (tag.parent === 0) els.push(el);
    else (nodes[tag.parent].c ??= []).push(el);
  }
  return { vb: box(tags[0].name), root: attrs(tags[0]), els };
}

const iconRoute = '00332121';

// The desktop app calls this after first paint. It runs once on the next turn, leaves nothing behind and uses unref to allow exit.
export function warmIconChecks(): void {
  setImmediate(() => {
    const api = requireAssets();
    warmPathReader(api.svg, api.iconPaths, api.iconDocuments);
  }).unref();
}

/**
 * Convert uploaded bytes to icons. A leading '<' indicates one SVG (requires opts.name), and '{' indicates JSON of the form {name: "SVG text"}.
 * Return one error code for an invalid file or rejected for individual icon failures.
 */
export async function importIcons(data: Uint8Array, opts: { name?: string; reader: PathReader }): Promise<IconImportResult> {
  if (!(data instanceof Uint8Array)) return { code: 'bad-request' };
  if (data.byteLength > THEME_LIMITS.iconFileBytes) return { code: 'too-large' };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { return { code: 'bad-svg' }; }
  const first = /\S/.exec(text)?.[0];
  const { reader } = opts;
  const cache = reader.cache ??= new Map();
  const icons: Record<string, ImportedIcon> = {};
  const rejected: Array<{ key: string; code: IconCode; note?: string }> = [];
  // Keep only the first REJECTED_MAX failures to bound result size and memory for large sets. The message shows a shorter excerpt.
  const reject = (key: string, code: IconCode, note?: string): void => { if (rejected.length < REJECTED_MAX) rejected.push({ key: key.slice(0, 80), code, ...(note ? { note } : {}) }); };
  const take = (names: string[], raw: Record<string, unknown>): void => {
    const kinds = new Uint8Array(names.length);
    const texts = names.map((name, i) => {
      const source = raw[name];
      kinds[i] = Number(typeof source === 'string');
      return typeof source === 'string' ? source : '';
    });
    const batch = readIconTags(names, texts, kinds, reader);
    const fails = new Map(batch.fails.map(fail => [fail.doc, fail]));
    const results = batch.docs.map((doc, index) => readSvg(doc, cache, fails.get(index)));
    const codes: IconCode[] = ['unknown-icon', 'bad-svg', 'too-large'];
    for (const [i, index] of batch.order.entries()) {
      const name = names[i];
      if (index < 0) { reject(name, codes[-1 - index]); continue; }
      const result = results[index];
      if (result instanceof Refusal) reject(name, result.code, result.note);
      else icons[name] = result;
    }
  };
  const named = typeof opts.name === 'string' && !!opts.name;
  const route = iconRoute[Number(first === '<') * 4 + Number(first === '{') * 2 + Number(named)];
  if (route === '2') return { code: 'bad-request' };
  if (route === '1') {
    take([opts.name!], { [opts.name!]: text });
    return { icons, rejected };
  }
  if (route !== '3') return { code: 'bad-svg' };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { code: 'bad-svg' }; }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { code: 'bad-svg' };
  // Yield every YIELD_EVERY icons to keep large sets from blocking the backend event loop.
  const names = Object.keys(raw);
  for (let i = 0; i < names.length; i += YIELD_EVERY) {
    if (i) await new Promise<void>(resolve => setImmediate(resolve));
    take(names.slice(i, i + YIELD_EVERY), raw as Record<string, unknown>);
  }
  return { icons, rejected };
}
