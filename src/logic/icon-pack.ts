/**
 * Validate imported icons after rewriting.
 * The main process checks rewritten SVG before saving. The renderer repeats the check before drawing on first display, restart or receipt in a connected window.
 * THEME_ICON_* in src/shared/theme-catalog.ts defines allowed values. The renderer can set validated numbers and keywords directly as attributes.
 */
import { ICON_NAMES } from '../shared/icon-names';
import {
  THEME_ICON_ATTRS, THEME_ICON_ELEMENTS, THEME_ICON_LICENSES, THEME_ICON_PACK_FORMAT, THEME_LIMITS,
  type ThemeIcon, type ThemeIconEl, type ThemeIconPack, type ThemeIconSource,
} from '../shared/theme-catalog';

export const ICON_PACK_VERSION = 1;
const NAMES: ReadonlySet<string> = new Set(ICON_NAMES);
/** Join the Pruv lookup list once to avoid passing hundreds of strings on every call. */
const NAME_LIST = ICON_NAMES.join('\n');
const ELEMENTS: ReadonlySet<string> = new Set(THEME_ICON_ELEMENTS);
const NUMBER_ATTRS: ReadonlySet<string> = new Set(THEME_ICON_ATTRS.number);
const WORDS: Readonly<Record<string, readonly string[]>> = THEME_ICON_ATTRS.word;
// Pruv generates value ranges, presentation attributes and color substitution rules. The shared catalog defines allowed names.
const iconRules = ["opacity fill-opacity stroke-opacity","r rx ry width height","stroke-width stroke-miterlimit","stroke-dashoffset stroke-dasharray","fill stroke","black #000 #000f #000000 #000000ff","href xlink:href","g"];
const iconLimits = [8,1000000,512] as const;
const iconMasks = [4,1,15,15,15,2,2] as const;
const [alphaMask, lengthMask, coordinateMask, ...viewMasks] = iconMasks;
const iconNumber = '7030501080808080';
const iconBounds = '10100000000000001000100000000000';
const iconSource = '1103110300002204';
const iconBranch = '11110020';
const [MAX_DEPTH, MAX_COORD, MAX_TRANSFORM] = iconLimits;
export { MAX_DEPTH };
const [opacity, lengths, stroke, dash, paints, black, references] = iconRules.slice(0, 7).map(group => group.split(' '));
const OPACITY = new Set(opacity);
const NONNEGATIVE = new Set([...lengths, ...stroke]);
const PAINTS = new Set(paints);
export const ICON_GROUP = iconRules[7];
const BLACK = new RegExp('^(?:' + black.join('|') + ')$', 'i');
export function iconPaint(name: string, value: string): string {
  return PAINTS.has(name) && BLACK.test(value.trim()) ? 'currentColor' : value;
}
export function forbiddenIconAttr(name: string): boolean {
  const lowered = name.toLowerCase();
  return lowered.startsWith('on') || references.includes(lowered);
}

/** Root SVG presentation attributes exclude shape coordinates. The renderer clears these attributes before switching icons. */
export const ICON_ROOT_ATTRS: readonly string[] = [...Object.keys(THEME_ICON_ATTRS.word), ...stroke, ...opacity, ...dash];
const ROOT_ATTRS: ReadonlySet<string> = new Set(ICON_ROOT_ATTRS);
/** Accept common literal icon colors (#rgb, #rrggbb, #rrggbbaa). Reject named colors, url() and other functions. */
const hexForms = [0,0,0,0,3,1,0,2,0,4];
export const HEX_COLOR = new RegExp('^#(?:' + hexForms.flatMap((form, n) => form ? ['[0-9a-fA-F]{' + (n - 1) + '}'] : []).join('|') + ')$');
export interface IconTag {
  style: number;
  invalid: number;
  name: string;
  attrs: Array<{ name: string; value: string }>;
  parent: number;
}
export type IconDocument = IconTag[] | string[] | null;
export interface IconBatch {
  order: number[];
  docs: IconDocument[];
  /** Document prefix read by Pruv. Rejection stages are 0 after the last tag's attributes, 2 after the element name and 3 after all tags. Codes are 1 for bad-svg and 2 for too-large. */
  fails: Array<{ doc: number; stage: number; code: number; note: string }>;
}
export interface PathReader {
  (text: string, limit: number, arity: Uint8Array): boolean;
  cache?: Map<string, boolean>;
  paths?(texts: string[], limit: number, arity: Uint8Array, ends: number[]): true | Uint8Array;
  documents?(texts: string[], limit: number, arity: Uint8Array, budget: number, depth: number, kinds: Uint8Array, maximum: number, names: readonly string[], allowed: string): IconBatch;
}
interface PendingPaths {
  pending: string[] | undefined;
  cache?: Map<string, boolean>;
}
type PathInput = PathReader | PendingPaths;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const NUMBER_AT = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const PATH_ARGS: Readonly<Record<string, number>> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
const PATH_ARITY = new Uint8Array(128).fill(255);
for (const [letter, n] of Object.entries(PATH_ARGS)) {
  PATH_ARITY[letter.charCodeAt(0)] = PATH_ARITY[letter.toUpperCase().charCodeAt(0)] = n;
}

export function readIconTags(names: string[], texts: string[], kinds: Uint8Array, reader: PathReader): IconBatch {
  const batch = reader.documents!(texts, MAX_COORD, PATH_ARITY, THEME_LIMITS.iconElements, MAX_DEPTH, kinds, THEME_LIMITS.iconSourceBytes, names, NAME_LIST);
  if (batch.order.length !== texts.length) throw new Error('bad-svg');
  return batch;
}

// Exercise every path command, decimals and exponents in a short path. Discard the result.
const WARM_PATH = 'M1 2.5L3 4H5V6C7 8 9 10 11 12S13 14 15 16Q17 18 19 20T21 22A1 1 0 0 1 23 24Zm-1-1e1l1 1h1v1c1 1 1 1 1 1s1 1 1 1q1 1 1 1t1 1a1 1 0 1 0 1 1z';

/** Warm up the validator so hard page faults loading native code from disk do not stall the first icon check. */
export function warmPathReader(read: PathReader, paths: NonNullable<PathReader['paths']>, documents: NonNullable<PathReader['documents']>): void {
  read(WARM_PATH, MAX_COORD, PATH_ARITY);
  // Exercise invalid path error returns and non-ASCII whitespace too.
  paths([WARM_PATH, 'M1 2 X', 'M1\u00a02L3\u20034'], MAX_COORD, PATH_ARITY, [1, 2, 3]);
  // Cover a single-path document and tag object conversion for groups, fills and shapes.
  documents([
    `<svg viewBox="0 0 24 24"><path d="${WARM_PATH}"/></svg>`,
    `<svg viewBox="0 0 24 24"><g fill="#000" stroke="none"><path d="${WARM_PATH}" fill-opacity=".5"/><circle cx="2" cy="2" r="1"/></g></svg>`,
  ], MAX_COORD, PATH_ARITY, THEME_LIMITS.iconElements, MAX_DEPTH, new Uint8Array([1, 1]), THEME_LIMITS.iconSourceBytes, ICON_NAMES.slice(0, 2), NAME_LIST);
}

export const ICON_PACK_EXTENSIONS = ['json'] as const;
const PACK_NAME = new RegExp('^[0-9a-f]{16}[.](' + ICON_PACK_EXTENSIONS.join('|') + ')$');
const NOTICE_NAME = /^[0-9a-f]{16}\.txt$/;
const SOURCE_CONTROL = /[\u0000-\u001f\u007f]/;
export const isIconPackName = (name: unknown): name is string => typeof name === 'string' && PACK_NAME.test(name);
export const isIconNoticeName = (name: unknown): name is string => typeof name === 'string' && NOTICE_NAME.test(name);
export const isIconName = (name: unknown): name is string => typeof name === 'string' && NAMES.has(name);
export const isIconLicense = (value: unknown): value is ThemeIconSource['license'] => typeof value === 'string' && (THEME_ICON_LICENSES as readonly string[]).includes(value);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// Omit the numbers themselves. Transforms need only the count, while points and dashes also need signs.
const iconList = '1010000011000000';
function numberList(text: string): { count: number; negative: boolean } | null {
  let count = 0;
  let negative = false;
  for (const part of text.split(/[\s,]+/)) {
    if (!part) continue;
    if (!NUMBER.test(part)) return null;
    const value = Number(part);
    if (Math.abs(value) > MAX_COORD) return null;
    if (value < 0) negative = true;
    count++;
  }
  return { count, negative };
}

/** Check path d for correct argument counts and finite coordinates. Require initial M or m and single-digit arc flags (0 or 1), even when adjacent. */
export function isPathData(text: string, reader?: PathInput): boolean {
  if (text.length > THEME_LIMITS.iconSourceBytes) return false;
  const cached = reader?.cache?.get(text);
  if (cached !== undefined) return cached;
  if (reader) {
    if (typeof reader !== 'function') {
      (reader.pending ??= []).push(text);
      return true;
    }
    return reader(text, MAX_COORD, PATH_ARITY);
  }
  return parsePathData(text);
}

function parsePathData(text: string): boolean {
  let at = 0;
  let first = true;
  const skip = (): void => { while (at < text.length && /[\s,]/.test(text[at])) at++; };
  const number = (): boolean => {
    skip();
    NUMBER_AT.lastIndex = at;
    const found = NUMBER_AT.exec(text);
    if (!found || !(Math.abs(Number(found[0])) <= MAX_COORD)) return false;
    at = NUMBER_AT.lastIndex;
    return true;
  };
  const flag = (): boolean => { skip(); if (text[at] !== '0' && text[at] !== '1') return false; at++; return true; };
  skip();
  while (at < text.length) {
    const command = text[at];
    const count = PATH_ARGS[command.toLowerCase()];
    if (count === undefined || (first && command.toLowerCase() !== 'm')) return false;
    first = false;
    at++;
    if (count === 0) { skip(); continue; }
    // Read one or more argument groups up to the next command letter.
    do {
      for (let index = 0; index < count; index++) {
        const ok = command.toLowerCase() === 'a' && (index === 3 || index === 4) ? flag() : number();
        if (!ok) return false;
      }
      skip();
    } while (at < text.length && !/[A-Za-z]/.test(text[at]));
  }
  return !first;
}

const iconTransforms = ["","translate scale rotate","translate scale","rotate","","","matrix"];
const transformsByCount = iconTransforms.map(names => names ? names.split(' ') : []);
/** Sequence of matrix, translate, scale and rotate transforms with numeric arguments only. */
export function isTransform(text: string): boolean {
  if (text.length > MAX_TRANSFORM) return false;
  const pattern = /\s*([a-z]+)\s*\(([^()]*)\)\s*,?/y;
  let at = 0;
  let any = false;
  while (at < text.length) {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (!found) return /^\s*$/.test(text.slice(at)) && any;
    const values = numberList(found[2]);
    if (!values || !transformsByCount[values.count]?.includes(found[1])) return false;
    at = pattern.lastIndex;
    any = true;
  }
  return any;
}

// Coordinates, lengths, opacity and viewBox share the same numeric validation flags.
function numericFlags(n: number): number {
  const slot = Number(n < 0) * 8 + Number(n === 0) * 4 + Number(n > 1) * 2 + Number(!(Math.abs(n) <= MAX_COORD));
  return Number(iconNumber[slot]);
}
export function isIconCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && inSourceRange(n, ICON_NAMES.length, false);
}
function inSourceRange(n: number, size: number, index: boolean): boolean {
  const slot = Number(index) * 16 + Number(n < 0) * 8 + Number(n === 0) * 4 + Number(n === size) * 2 + Number(n > size);
  return iconBounds[slot] === '1';
}

/** Validate one attribute value against the catalog. Return false for unknown names. */
export function isIconAttr(name: string, value: unknown, reader?: PathInput): value is string {
  if (typeof value !== 'string') return false;
  if (name === 'd') return isPathData(value, reader);
  if (value.length > THEME_LIMITS.iconSourceBytes) return false;
  if (NUMBER_ATTRS.has(name)) {
    if (!NUMBER.test(value.trim())) return false;
    const flags = numericFlags(Number(value));
    const mask = OPACITY.has(name) ? alphaMask : NONNEGATIVE.has(name) ? lengthMask : coordinateMask;
    return !!(flags & mask);
  }
  if (PAINTS.has(name) && HEX_COLOR.test(value)) return true;
  if (name === 'stroke-dasharray' || name === 'points') {
    const list = numberList(value);
    if (!list) return false;
    const slot = Number(name === 'points') * 8 + Number(!list.count) * 4 + (list.count % 2) * 2 + Number(list.negative);
    return iconList[slot] === '1';
  }
  if (Object.hasOwn(WORDS, name)) return WORDS[name].includes(value);
  if (name === 'transform') return isTransform(value);
  return false;
}

function checkAttrs(raw: unknown, allowed?: ReadonlySet<string>, reader?: PathInput): Record<string, string> | null {
  if (!isObject(raw)) return null;
  let out: Record<string, string> | undefined;
  for (const name in raw) {
    if (!Object.hasOwn(raw, name)) continue;
    const value = raw[name];
    if ((allowed && !allowed.has(name)) || !isIconAttr(name, value, reader)) return null;
    if (out === undefined && name === 'd') out = { d: value };
    else (out ??= {})[name] = value;
  }
  return out ?? {};
}

/** Track both tree depth and element count (limit 64). Return null for an invalid tree. */
function checkEls(raw: unknown, budget: { left: number }, depth: number, reader?: PathInput): ThemeIconEl[] | null {
  if (!Array.isArray(raw) || raw.length > budget.left) return null;
  const out = new Array<ThemeIconEl>(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isObject(item)) return null;
    const tag = item.t;
    if (typeof tag !== 'string' || !ELEMENTS.has(tag) || --budget.left < 0) return null;
    const attrs = checkAttrs(item.a, undefined, reader);
    if (!attrs) return null;
    const children = item.c;
    const step = iconBranch[Number(children !== undefined) * 4 + Number(tag === ICON_GROUP) * 2 + Number(depth >= MAX_DEPTH)];
    if (step === '0') return null;
    if (step === '2') {
      const nested = checkEls(children, budget, depth + 1, reader);
      if (!nested) return null;
      out[i] = { t: tag, a: attrs, c: nested };
    } else out[i] = { t: tag, a: attrs };
  }
  return out;
}

export function isIconBox(value: unknown): value is ThemeIcon['vb'] {
  if (!Array.isArray(value) || value.length !== viewMasks.length) return false;
  for (let i = 0; i < viewMasks.length; i++) {
    if (!(i in value)) {
      if (i < 2) continue;
      return false;
    }
    const n = value[i];
    if (typeof n !== 'number' || !(numericFlags(n) & viewMasks[i])) return false;
  }
  return true;
}

/** Validate one rewritten icon. The pack's sourceCount bounds src indices. Return null on failure. */
export function checkIcon(raw: unknown, sourceCount: number, reader?: PathInput): ThemeIcon | null {
  return checkIconWithBudget(raw, sourceCount, { left: 0 }, reader);
}

function checkIconWithBudget(raw: unknown, sourceCount: number, budget: { left: number }, reader?: PathInput): ThemeIcon | null {
  budget.left = THEME_LIMITS.iconElements;
  if (!isObject(raw)) return null;
  const vb = raw.vb;
  if (!isIconBox(vb)) return null;
  const src = raw.src as number;
  if (!Number.isInteger(src) || !inSourceRange(src, sourceCount, true)) return null;
  const root = checkAttrs(raw.root, ROOT_ATTRS);
  if (!root) return null;
  const els = checkEls(raw.els, budget, 0, reader);
  if (!els || els.length === 0) return null;
  return { vb, root, els, src };
}

export function checkIconSource(raw: unknown): ThemeIconSource | null {
  if (!isObject(raw) || !isIconLicense(raw.license)) return null;
  const { source, notice } = raw;
  const valid = typeof source === 'string' && !!source && source.length <= THEME_LIMITS.iconSourceMax && !SOURCE_CONTROL.test(source);
  const step = iconSource[Number(source !== undefined) * 8 + Number(valid) * 4 + Number(notice !== undefined) * 2 + Number(isIconNoticeName(notice))];
  if (step === '0') return null;
  const out: ThemeIconSource = { license: raw.license };
  if (step === '2' || step === '4') out.source = source as string;
  if (step === '3' || step === '4') out.notice = notice as string;
  return out;
}

/**
 * Validate parsed pack JSON. Skip malformed icons and unknown names so the remaining icons can still render.
 * Return null for an invalid format or sources. dropped counts omitted names.
 */
export function readIconPack(raw: unknown, reader?: PathReader): { pack: ThemeIconPack; dropped: number } | null {
  if (!isObject(raw) || raw.format !== THEME_ICON_PACK_FORMAT || raw.formatVersion !== ICON_PACK_VERSION) return null;
  const rawSources = raw.sources;
  if (!Array.isArray(rawSources) || !isIconCount(rawSources.length)) return null;
  const rawIcons = raw.icons;
  if (!isObject(rawIcons)) return null;
  const sources = new Array<ThemeIconSource>(rawSources.length);
  for (let i = 0; i < rawSources.length; i++) {
    const source = checkIconSource(rawSources[i]);
    if (!source) return null;
    sources[i] = source;
  }
  const icons: Record<string, ThemeIcon> = {};
  let dropped = 0;
  const batch = reader?.paths;
  const current: (PendingPaths & { left: number }) | undefined = batch
    ? { left: 0, pending: undefined, cache: reader?.cache }
    : undefined;
  const owners: string[] = [];
  const ends: number[] = [];
  const input = current ?? reader;
  const budget = current ?? { left: 0 };
  for (const name in rawIcons) {
    if (!Object.hasOwn(rawIcons, name)) continue;
    const start = current?.pending?.length ?? 0;
    const checked = isIconName(name) ? checkIconWithBudget(rawIcons[name], sources.length, budget, input) : null;
    if (!checked) {
      if (current?.pending) current.pending.length = start;
      dropped++;
      continue;
    }
    icons[name] = checked;
    if (current?.pending && current.pending.length > start) {
      owners.push(name);
      ends.push(current.pending.length);
    }
  }
  if (batch && current?.pending?.length) {
    const paths = current.pending;
    const valid = batch(paths, MAX_COORD, PATH_ARITY, ends);
    if (valid !== true) {
      if (valid.length !== owners.length) return null;
      for (let i = valid.indexOf(0); i >= 0; i = valid.indexOf(0, i + 1)) {
        delete icons[owners[i]];
        dropped++;
      }
    } else if (reader?.cache) {
      for (const text of paths) reader.cache.set(text, true);
    }
  }
  return { pack: { format: THEME_ICON_PACK_FORMAT, formatVersion: ICON_PACK_VERSION, sources, icons }, dropped };
}
