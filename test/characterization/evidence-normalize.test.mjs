// Pins normalizeEvidence (src/backend/evidence.ts) before it moves to native code.
// Expected values live in baselines recorded with LAIR_CHAR_RECORD=1. Nothing here is written by hand.
// Outputs are stored as JSON text so that key order counts. Long ones are stored as a sha256 with counts.
// Each output is normalized a second time; a row has `again` only where the second result differs.
// The plain asserts only make sure that a fitting case reaches the stage it is named after.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { checkBaseline } from './harness/scenario.mjs';

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'lair-evidence-normalize-')));
let api;

before(async () => {
  // The bundle loads the native module from ../documents/native beside itself, as the built app does.
  const script = join(directory, 'desktop', 'x.cjs');
  const native = `documents/native/checkpoints-${process.platform}-${process.arch}.node`;
  cpSync(join('dist', native), join(directory, native));
  await build({
    stdin: { contents: "export * from './src/backend/evidence';", resolveDir: process.cwd(), loader: 'ts' },
    outfile: script, bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'original-fs'], logLevel: 'warning',
  });
  api = createRequire(import.meta.url)(script);
});

after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));

// ---- Inputs ----

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const hex = ch => ch.repeat(64);
const EARLIER = uuid(901);
const EARLIER2 = uuid(902);
const OTHER = uuid(999);
const PRIOR = new Set([EARLIER, EARLIER2]);
const MISSING = Symbol('missing');
const PAGE = { kind: 'page', page: 1 };
const WIRE = { key: 'wireDocs.omit.page', args: { ranges: '1-2' } };

const source = (n = 1, extra = {}) => ({ n, name: `doc-${n}.pdf`, kind: 'pdf', origin: 'request', attachmentId: uuid(n),
  sourceVersion: hex('a'), version: hex('b'), mode: 'full', included: 2, total: 5, omitted: [], notes: [], ...extra });
const projectSource = (n = 1, extra = {}) => {
  const { attachmentId, ...rest } = source(n);
  return { ...rest, origin: 'project', projectId: uuid(500), sourceId: uuid(600 + n), ...extra };
};
const item = (s = 1, c = 1, extra = {}) => ({ s, c, loc: PAGE, chars: 10, ...extra });
const cite = (s = 1, c = 1, extra = {}) => ({ s, c, loc: PAGE, ...extra });
const skip = (extra = {}) => ({ name: 'slow.pdf', origin: 'request', reason: 'still reading', ...extra });
const budget = (extra = {}) => ({ chars: 1000, known: true, note: 'about 1000 characters', ...extra });
const range = (count, make) => Array.from({ length: count }, (_, index) => make(index + 1, index));
const changed = (base, field, value) => {
  const next = { ...base, [field]: value };
  if (value === MISSING) delete next[field];
  return next;
};
const label = value => {
  if (value === MISSING) return 'missing';
  const text = typeof value === 'number' || value === undefined ? String(value) : JSON.stringify(value);
  return text.length <= 60 ? text : `${text.slice(0, 20)}..(${text.length})`;
};

// ---- Recording ----

const size = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function shown(output) {
  if (output === undefined) return 'undefined';
  const json = JSON.stringify(output);
  if (json.length <= 1000) return json;
  return {
    sha256: createHash('sha256').update(json).digest('hex'), bytes: Buffer.byteLength(json), keys: Object.keys(output).join(','),
    sources: output.sources.length, items: output.items.length, cited: output.cited.length, excerpts: output.cited.filter(entry => 'excerpt' in entry).length,
    unknown: output.unknown.length, skipped: output.skipped?.length ?? null, citedDropped: output.citedDropped ?? null,
    itemsDropped: output.itemsDropped ?? null, sourcesDropped: output.sourcesDropped ?? null, webBytes: output.web ? size(output.web) : null,
  };
}

/** Rows for one baseline. add() returns the output so that a case can check which path it took. */
function table() {
  const rows = [];
  const add = (name, input, prior = PRIOR) => {
    const output = api.normalizeEvidence(input, prior);
    const row = { name, out: shown(output) };
    if (output !== undefined) {
      const again = api.normalizeEvidence(JSON.parse(JSON.stringify(output)), prior);
      if (JSON.stringify(again) !== JSON.stringify(output)) row.again = shown(again);
    }
    rows.push(row);
    return output;
  };
  return { rows, add };
}

// ---- Inputs, sources and the empty result ----

test('evidence normalization: input and source fields', () => {
  const { rows, add } = table();
  const values = [undefined, null, 0, 1, Number.NaN, '', 'text', true, false, [], [source()], () => source(), {}];
  values.forEach((value, index) => add(`input #${index} ${typeof value}`, value));
  for (const value of [MISSING, null, 'x', {}, 1]) add(`sources ${label(value)}`, changed({ unknown: ['S1-1'] }, 'sources', value));
  add('junk source entries', { sources: [null, 1, 'a', [], {}, source(1)] });

  const HEXES = [MISSING, '', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${hex('a')}\n`, 1, null, '0123456789abcdef'.repeat(4)];
  const COUNTS = [MISSING, -1, -0, 0, 1.5, '2', null, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, 2 ** 53];
  const IDS = [MISSING, '', 'x', uuid(7), 'ABCDEF00-0000-4000-8000-ABCDEF000000', uuid(7).replaceAll('-', ''), `${uuid(7)}\n`, ` ${uuid(7)}`, 1, null];
  const fields = {
    n: [MISSING, 0, -1, 1.5, '1', null, Number.NaN, 1, Number.MAX_SAFE_INTEGER, 2 ** 53],
    name: [MISSING, '', 1, null, ['a'], '\u0000\u0000', '\uD800', '\uDC00', ' '],
    kind: [MISSING, 'pdf', 'docx', 'xlsx', 'csv', 'text', 'image', 'unknown', 'unsupported', 'PDF', 1, null],
    origin: [MISSING, 'user', 'Request', 'project', 1, null],
    mode: [MISSING, 'full', 'search', 'partial', 'FULL', null],
    sourceVersion: HEXES,
    version: HEXES,
    included: COUNTS,
    total: COUNTS,
    attachmentId: IDS,
  };
  for (const [field, list] of Object.entries(fields)) for (const value of list) add(`request source ${field} ${label(value)}`, { sources: [changed(source(1), field, value)] });
  for (const field of ['projectId', 'sourceId']) for (const value of IDS) add(`project source ${field} ${label(value)}`, { sources: [changed(projectSource(1), field, value)] });
  add('project source without ids but with attachmentId', { sources: [changed(changed(projectSource(1, { attachmentId: uuid(1) }), 'projectId', MISSING), 'sourceId', MISSING)] });
  add('request source with only project ids', { sources: [changed(source(1, { projectId: uuid(2), sourceId: uuid(3) }), 'attachmentId', MISSING)] });
  add('request source drops project ids', { sources: [source(1, { projectId: uuid(2), sourceId: uuid(3), extra: 1 })] });
  add('project source drops attachmentId', { sources: [projectSource(1, { attachmentId: uuid(2), extra: 1 })] });
  add('input key order is not kept', { unknown: [], items: [], sources: [Object.fromEntries(Object.entries(source(1)).reverse())], extra: 1 });

  add('total below included', { sources: [source(1, { included: 7, total: 3 })] });
  add('total equals included', { sources: [source(1, { included: 3, total: 3 })] });
  add('duplicate n keeps the first', { sources: [source(1), source(1, { name: 'second' }), source(2), projectSource(2)] });
  add('invalid entry does not reserve n', { sources: [source(1, { mode: 'x' }), source(1, { name: 'second' })] });
  add('sources keep input order', { sources: [source(3), source(1), source(2)] });
  add('source cap', { sources: [source(1, { mode: 'x' }), ...range(70, n => source(n))], items: [item(64, 1), item(65, 1)] });

  add('items alone', { items: [item()] });
  add('budget alone', { budget: budget() });
  add('items, budget and counters alone', { items: [item()], budget: budget(), citedDropped: 3, itemsDropped: 2, sourcesDropped: 1 });
  add('unknown alone', { unknown: ['S1-1'] });
  add('skipped alone', { skipped: [skip()] });
  add('earlier cite alone', { cited: [cite(1, 1, { turnId: EARLIER })] });
  for (const value of [0, 3, -1, 1.5, '3', null]) add(`incoming sourcesDropped ${label(value)}`, { sources: [source(1)], sourcesDropped: value });
  add('every part', { budget: budget(), skipped: [skip()], unknown: ['S9-9'], cited: [cite()], items: [item()], sources: [source(1)],
    citedDropped: 1, itemsDropped: 2, sourcesDropped: 3 });
  checkBaseline('evidence-normalize-input', rows);
});

// ---- Text fields and display keys ----

test('evidence normalization: names, notes, omitted and display keys', () => {
  const { rows, add } = table();
  const names = {
    'NUL inside': 'a\u0000b\u0000', 'NUL removed before the cut': 'a\u0000'.repeat(250), 'exactly 200': 'x'.repeat(200), '201': 'x'.repeat(201),
    'pair across the cut': `${'x'.repeat(199)}😀tail`, 'pair ending on the cut': `${'x'.repeat(198)}😀tail`, 'Korean 201': '가'.repeat(201),
    'lone high first': '\uD800abc', 'lone low alone': '\uDC00', 'lone low at end': 'abc\uDC00', 'lone high at end': 'abc\uD800',
    'two lone highs at end': 'abc\uD800\uD800', 'three lone highs at end': 'abc\uD800\uD800\uD800', 'high exposed by NUL removal': 'abc\uD800\u0000',
  };
  for (const [name, value] of Object.entries(names)) add(`name ${name}`, { sources: [source(1, { name: value })] });

  const keys = {
    'no key': {}, 'empty key': { key: '' }, 'key 200': { key: 'k'.repeat(200) }, 'key 201': { key: 'k'.repeat(201) }, 'number key': { key: 1 },
    'null': null, 'string': 'wireDocs.omit.page', 'array': [WIRE], 'args array': { key: 'k', args: [] }, 'args null': { key: 'k', args: null },
    'args empty': { key: 'k', args: {} }, 'args object value': { key: 'k', args: { a: {} } }, 'args boolean value': { key: 'k', args: { a: true } },
    'args NaN': { key: 'k', args: { a: Number.NaN } }, 'args number': { key: 'k', args: { a: 1.5 } }, 'string arg 500': { key: 'k', args: { a: 'v'.repeat(500) } },
    'string arg 501': { key: 'k', args: { a: 'v'.repeat(501) } }, 'Korean arg 500': { key: 'k', args: { a: '가'.repeat(500) } },
    'unknown key': { key: 'no.such.key' }, 'extra properties': { extra: 1, args: { a: 'b' }, key: 'k', more: { deep: true } },
  };

  for (const [field, meta, each] of [['omitted', 'omittedI18n', 300], ['notes', 'notesI18n', 400]]) {
    const one = (name, values, pairs = MISSING) => add(`${field}: ${name}`, { sources: [changed(source(1, { [field]: values }), meta, pairs)] });
    for (const value of [MISSING, null, 'text', 1, {}, { 0: 'a', length: 1 }]) add(`${field}: not an array ${label(value)}`, { sources: [changed(source(1, { [meta]: [WIRE] }), field, value)] });
    one('plain', ['first', 'second']);
    one('equal keys', ['first', 'second'], [WIRE, null]);
    one('all keys invalid', ['first', 'second'], [null, {}]);
    one('shorter keys', ['first', 'second'], [WIRE]);
    one('longer keys', ['first', 'second'], [WIRE, WIRE, WIRE]);
    for (const value of [null, 'x', WIRE, {}]) one(`keys not an array ${label(value)}`, ['first'], value);
    one('empty keys for empty list', [], []);
    one('keys without list', [], [WIRE]);
    for (const [name, value] of Object.entries(keys)) one(`key ${name}`, ['first', 'second'], [value, { key: 'second' }]);
    const mixed = ['a', '', 1, null, {}, 'b', undefined, 'c'];
    one('non-strings filtered with their keys', mixed, mixed.map((_, index) => ({ key: `k${index}` })));
    one('keys matched to the unfiltered length', ['a', '', 'b'], [{ key: 'k0' }, { key: 'k2' }]);
    one('only filtered entries had keys', ['', 'b'], [{ key: 'k0' }, null]);
    one('NUL removed', ['a\u0000b'], [WIRE]);
    one('NUL-only string', ['\u0000', 'b'], [{ key: 'k0' }, null]);
    one('lone high surrogate only', ['\uD800', 'b'], [{ key: 'k0' }, null]);
    one('lone surrogates', ['a\uDC00', '\uD800b', 'c\uD800\uD800']);
    one('exact length', ['x'.repeat(each), '가'.repeat(each)]);
    one('over length', ['x'.repeat(each + 1), '가'.repeat(each + 1)], [WIRE, null]);
    one('pair across the cut', [`${'x'.repeat(each - 1)}😀`, `${'x'.repeat(each - 2)}😀tail`]);
    one('NUL removed before the cut', ['a\u0000'.repeat(each + 20)]);
    one('20 entries', range(20, n => `entry ${n}`), range(20, n => ({ key: `k${n}` })));
    one('21 entries', range(21, n => `entry ${n}`), range(21, n => ({ key: `k${n}` })));
    one('skipped entries do not count toward 20', ['', 1, ...range(22, n => `entry ${n}`)], range(24, n => ({ key: `k${n}` })));
    one('only the 21st has a key', range(21, n => `entry ${n}`), range(21, n => (n === 21 ? WIRE : null)));
  }
  add('both display key lists', { sources: [source(1, { omitted: ['a'], omittedI18n: [WIRE], notes: ['b'], notesI18n: [{ key: 'k' }] })] });
  checkBaseline('evidence-normalize-text', rows);
});

// ---- Locations and items ----

const CELLS = { kind: 'cells', sheet: 'Sheet1', range: 'A1:B2', row1: 1, row2: 2, col1: 1, col2: 2 };
const LOCS = [
  { kind: 'image' }, { kind: 'image', page: 3 }, PAGE, { kind: 'page', page: Number.MAX_SAFE_INTEGER, extra: 1 },
  ...[MISSING, 0, -1, 1.5, '1', null, Number.NaN, 2 ** 53].map(page => changed(PAGE, 'page', page)),
  ...['block', 'lines'].flatMap(kind => [
    { kind, from: 1, to: 1 }, { to: 9, from: 3, kind, extra: 1 }, { kind, from: 5, to: 4 }, { kind, from: 0, to: 4 }, { kind, from: 1.5, to: 4 },
    { kind, from: 1, to: 4.5 }, { kind, from: -2, to: -1 }, { kind, from: '1', to: 2 }, { kind, from: 1, to: '2' }, { kind, from: 1, to: 2 ** 53 }, { kind, from: 1 }, { kind, to: 1 },
  ]),
  CELLS,
  { ...CELLS, row1: 2, row2: 2, col1: 2, col2: 2, extra: 1 },
  ...['row1', 'row2', 'col1', 'col2'].flatMap(field => [MISSING, 0, -1, 1.5, '1', 2 ** 53].map(value => changed(CELLS, field, value))),
  { ...CELLS, row1: 3 }, { ...CELLS, col1: 3 },
  ...[MISSING, null, 1, '', '\u0000', 's'.repeat(100), 's'.repeat(101), `${'s'.repeat(99)}😀`].map(sheet => changed(CELLS, 'sheet', sheet)),
  ...[MISSING, null, 1, '', '\u0000', '\uD800', 'r'.repeat(60), 'r'.repeat(61), `${'r'.repeat(59)}😀`].map(value => changed(CELLS, 'range', value)),
  undefined, null, 'page', 1, true, [], {}, { kind: 'x' }, { kind: 'Page', page: 1 }, { page: 1 },
];

test('evidence normalization: locations and items', () => {
  const { rows, add } = table();
  LOCS.forEach((loc, index) => add(`loc #${index}`, { sources: [source(1)], items: [item(1, 1, { loc })], cited: [cite(1, 2, { loc, turnId: EARLIER })] }));

  const base = { sources: [source(1), source(2)] };
  for (const field of ['s', 'c', 'chars']) for (const value of [MISSING, 0, -1, 1.5, '1', null, Number.NaN, 2 ** 53, Number.MAX_SAFE_INTEGER]) {
    add(`item ${field} ${label(value)}`, { ...base, items: [changed(item(), field, value)] });
  }
  for (const value of [null, 'x', {}, 1]) add(`items ${label(value)}`, { ...base, items: value });
  add('junk item entries', { ...base, items: [null, 1, 'a', [], {}, item()] });
  add('unknown source', { ...base, items: [item(3, 1), item(2, 1), item(1, 2, { extra: 1 })] });
  add('duplicate item keeps the first', { ...base, items: [item(1, 1), item(1, 1, { chars: 99, loc: { kind: 'image' } }), item(2, 1), item(1, 2)] });
  add('invalid item does not reserve the key', { ...base, items: [item(1, 1, { loc: null }), item(1, 1, { chars: 5 })] });
  const many = range(405, c => item(1, c));
  add('400 items', { ...base, items: many.slice(0, 400) });
  add('405 items', { ...base, items: many });
  add('405 items plus incoming', { ...base, items: many, itemsDropped: 7 });
  add('duplicates and invalid entries past the cap', { ...base, items: [...many, many[0], many[404], item(9, 1), item(1, 500, { chars: -1 })] });
  for (const value of [0, 5, -1, 1.5, '3', null]) add(`incoming itemsDropped ${label(value)}`, { ...base, items: [item()], itemsDropped: value });
  checkBaseline('evidence-normalize-items', rows);
});

// ---- Citations, unknown citations, skipped sources and budget ----

test('evidence normalization: cited, unknown, skipped and budget', () => {
  const { rows, add } = table();
  const base = { sources: [source(1), source(2)], items: [item(1, 1), item(1, 2)] };
  const cited = (name, list, extra = {}, prior = PRIOR) => add(`cited ${name}`, { ...base, cited: list, ...extra }, prior);
  cited('matching item', [cite(1, 1)]);
  cited('no matching item', [cite(1, 3)]);
  cited('no matching item after incoming drop', [cite(1, 3)], { itemsDropped: 3 });
  cited('no matching item after invalid incoming drop', [cite(1, 3)], { itemsDropped: -3 });
  cited('no source', [cite(3, 1)]);
  cited('no source after incoming drop', [cite(3, 1)], { itemsDropped: 3 });
  cited('item dropped over the cap', [cite(1, 401), cite(1, 999)], { items: range(401, c => item(1, c)) });
  cited('loc differs from the item', [cite(1, 1, { loc: { kind: 'image' } })]);
  cited('extra fields', [cite(1, 1, { extra: 1, chars: 3 })]);
  for (const value of [null, 'x', {}, 1]) cited(`list ${label(value)}`, value);
  cited('junk entries', [null, 1, 'a', [], {}, cite(1, 1)]);
  for (const field of ['s', 'c', 'loc']) for (const value of [MISSING, 0, 1.5, '1', null]) cited(`${field} ${label(value)}`, [changed(cite(1, 1), field, value)]);

  const turns = [undefined, null, 0, 1, '', 'x', false, {}, [EARLIER], EARLIER, EARLIER2, OTHER, EARLIER.replace('-4000-', '-4000_')];
  turns.forEach((turnId, index) => cited(`turnId #${index} with item`, [cite(1, 1, { turnId })]));
  turns.forEach((turnId, index) => cited(`turnId #${index} without source`, [cite(7, 7, { turnId })]));
  cited('turnId in a set but not an identifier', [cite(1, 1, { turnId: 'abc' })], {}, new Set(['abc']));
  cited('turnId case differs from the set', [cite(1, 1, { turnId: 'abcdef00-0000-4000-8000-abcdef000000' })], {}, new Set(['ABCDEF00-0000-4000-8000-ABCDEF000000']));
  cited('turnId with empty set', [cite(1, 1, { turnId: EARLIER }), cite(1, 2)], {}, new Set());

  const excerpts = [MISSING, '', 1, null, '\u0000', '\uD800', 'text', 'a\u0000b', 'x'.repeat(400), 'x'.repeat(401), '가'.repeat(401), `${'x'.repeat(399)}😀`, 'x\uD800\uD800', 'x\uDC00'];
  excerpts.forEach((excerpt, index) => cited(`excerpt #${index}`, [changed(cite(1, 1, { excerptAt: { offset: 5, line: 2 } }), 'excerpt', excerpt)]));
  const positions = [MISSING, null, 'x', 1, [], {}, { offset: 0 }, { offset: 5, line: 3 }, { line: 3, offset: 5, extra: 1 }, { line: 3 }, { offset: -1, line: 3 },
    { offset: 1.5, line: 3 }, { offset: '1' }, { offset: 2 ** 53 }, { offset: 5, line: 0 }, { offset: 5, line: 1.5 }, { offset: 5, line: '2' }, { offset: 5, line: null }];
  positions.forEach((excerptAt, index) => cited(`excerptAt #${index}`, [changed(cite(1, 1, { excerpt: 'text' }), 'excerptAt', excerptAt)]));
  cited('key order', [{ turnId: EARLIER, excerptAt: { line: 2, offset: 1 }, excerpt: 'e', loc: PAGE, c: 1, s: 1 }]);

  cited('duplicate: current first', [cite(1, 1, { excerpt: 'current' }), cite(1, 1, { turnId: EARLIER, excerpt: 'earlier' })]);
  cited('duplicate: earlier first', [cite(1, 1, { turnId: EARLIER }), cite(1, 1), cite(1, 1, { turnId: EARLIER2 })]);
  cited('rejected entry does not reserve the key', [cite(1, 1, { turnId: OTHER }), cite(1, 1, { excerpt: 'kept' })]);
  const many = range(33, c => cite(1, c, { turnId: EARLIER }));
  cited('30', many.slice(0, 30));
  cited('33', many);
  cited('33 plus incoming', many, { citedDropped: 2 });
  cited('33 with duplicates and invalid past the cap', [...many, many[0], many[32], cite(1, 50, { turnId: OTHER })]);
  for (const value of [0, 4, -1, 1.5, '3', null]) cited(`incoming citedDropped ${label(value)}`, [cite(1, 1)], { citedDropped: value });
  add('citedDropped alone', { citedDropped: 4 });

  const patterns = ['S1-1', 'S0-0', 'S000001-000001', 'S123456-123456', 'S1234567-1', 'S1-1234567', 's1-1', 'S1-', 'S-1', 'S11', 'S1-1-1', ' S1-1', 'S1-1 ', 'S1-1\n',
    '[S1-1]', 'S\u0661-1', 'S1\u20131', '', 1, null, {}, ['S1-1']];
  patterns.forEach((value, index) => add(`unknown pattern #${index} ${label(value)}`, { unknown: [value] }));
  for (const value of [null, 'S1-1', {}]) add(`unknown list ${label(value)}`, { sources: [source(1)], unknown: value });
  add('unknown duplicates and order', { unknown: ['S2-2', 'S1-1', 'S2-2', 'S02-02', 'S1-1'] });
  add('unknown already cited', { ...base, cited: [cite(1, 1), cite(9, 9, { turnId: EARLIER }), cite(8, 8, { turnId: OTHER })], unknown: ['S1-1', 'S01-1', 'S9-9', 'S8-8', 'S1-2'] });
  add('unknown cited past the cap', { cited: many, unknown: ['S1-31', 'S1-33', 'S1-34'] });
  add('unknown 30', { unknown: range(30, n => `S9-${n}`) });
  add('unknown cap', { unknown: ['x', 'S9-1', 'S9-1', ...range(35, n => `S9-${n}`)] });

  const skipped = (name, list) => add(`skipped ${name}`, { sources: [source(1)], skipped: list });
  for (const value of [null, 'x', {}, 1, []]) skipped(`list ${label(value)}`, value);
  skipped('junk entries', [null, 1, 'a', [], {}, skip()]);
  for (const field of ['name', 'reason']) for (const value of [MISSING, '', 1, null, '\u0000', '\uD800', 'a\u0000b', ' ']) skipped(`${field} ${label(value)}`, [changed(skip(), field, value)]);
  for (const value of [MISSING, 'request', 'project', 'user', 1, null]) skipped(`origin ${label(value)}`, [changed(skip(), 'origin', value)]);
  skipped('long values', [skip({ name: `${'x'.repeat(199)}😀`, reason: '가'.repeat(301) }), skip({ name: 'y'.repeat(201), reason: `${'y'.repeat(299)}😀` })]);
  skipped('duplicates are kept', [skip(), skip()]);
  const reasons = [WIRE, { key: 'k' }, { key: '' }, {}, null, 'k', [], { key: 'k', args: { a: 'v'.repeat(500) } }, { key: 'k', args: { a: 'v'.repeat(501) } },
    { more: 1, args: { a: 1 }, key: 'k' }, { key: 'k', args: { a: null } }];
  reasons.forEach((reasonI18n, index) => skipped(`reasonI18n #${index}`, [skip({ reasonI18n, extra: 1 })]));
  skipped('16', range(16, n => skip({ name: `s${n}` })));
  skipped('cap counts only valid entries', [skip({ origin: 'x' }), null, ...range(18, n => skip({ name: `s${n}` }))]);

  const withBudget = (name, value) => add(`budget ${name}`, { sources: [source(1)], budget: value });
  for (const value of [MISSING, null, 'x', 1, [], {}, true]) withBudget(`value ${label(value)}`, value);
  for (const value of [MISSING, 0, -1, 1.5, '1', null, Number.NaN, 2 ** 53]) withBudget(`chars ${label(value)}`, changed(budget(), 'chars', value));
  for (const value of [MISSING, true, false, 0, 'true', null]) withBudget(`known ${label(value)}`, changed(budget(), 'known', value));
  for (const value of [MISSING, '', 1, null, '\u0000', 'a\u0000b', '가'.repeat(300), '가'.repeat(301), `${'x'.repeat(299)}😀`]) withBudget(`note ${label(value)}`, changed(budget(), 'note', value));
  reasons.forEach((noteI18n, index) => withBudget(`noteI18n #${index}`, budget({ noteI18n, extra: 1 })));
  withBudget('key order', { noteI18n: WIRE, note: 'n', known: false, chars: 1 });
  checkBaseline('evidence-normalize-cited', rows);
});

// ---- Web evidence ----

const ref = (n, turnId) => (turnId === undefined ? { n } : { turnId, n });
const web = (extra = {}) => ({
  policy: { control: 'enforced', sites: ['Example.com', 'example.com', 'a.org'] },
  searches: [{ i: 1, q: '검색어', status: 'ok' }],
  sources: [{ n: 1, url: 'https://example.com/a', title: 'A', snippet: 'body', from: [1, 2, 1] }],
  cited: [
    { url: 'https://example.com/a', state: 'opened', ref: ref(1) },
    { url: 'https://example.com/b', state: 'listed', ref: ref(1, EARLIER) },
    { url: 'https://example.com/c', state: 'listed', ref: ref(2, OTHER) },
    { url: 'https://example.com/d', state: 'listed', ref: ref(9) },
  ],
  ...extra,
});

test('evidence normalization: web evidence', () => {
  const { rows, add } = table();
  const alone = add('web alone', { web: web() });
  assert.ok(alone?.web, 'the valid web value was rejected');
  add('web with an input earlier list', { web: web({ earlier: [OTHER] }) });
  add('web with an invalid earlier value', { web: web({ earlier: 'x' }) });
  add('web with an empty set of earlier turns', { web: web({ earlier: [EARLIER, OTHER] }) }, new Set());
  add('web with every turn listed', { web: web() }, new Set([EARLIER, OTHER]));
  add('web with extra fields', { web: web({ extra: 1 }) });
  add('web after documents', { web: web(), sources: [source(1)], items: [item()], cited: [cite()], budget: budget(), skipped: [skip()], itemsDropped: 1, sourcesDropped: 1 });
  for (const value of [undefined, null, 0, 1, '', 'x', true, [], [web()], {}]) {
    add(`web only ${label(value).slice(0, 30)}`, { web: value });
    add(`documents and web ${label(value).slice(0, 30)}`, { sources: [source(1)], web: value });
  }
  add('web without policy', { web: changed(web(), 'policy', MISSING) });
  add('web with unknown control', { web: web({ policy: { control: 'some' } }) });
  add('web with policy alone', { web: { policy: { control: 'none', off: true } } });
  add('web with junk entries', { web: web({ searches: [null, { i: 0 }, { i: 1, q: 'q', status: 'ok' }, { i: 1, q: 'again', status: 'ok' }], sources: [1, { n: 1 }, { n: 2, url: 'not a url' }], cited: 'x' }) });
  add('web over count limits', { web: web({
    searches: range(25, i => ({ i, q: `q${i}`, status: 'ok' })),
    sources: range(70, n => ({ n, url: `https://example.com/${n}`, from: [1] })),
    cited: range(35, n => ({ url: `https://example.com/${n}`, state: 'listed', ref: ref(n) })),
  }) });
  const heavy = add('web over its byte limit', { sources: [source(1)], web: web({
    sources: range(60, n => ({ n, url: `https://example.com/${n}`, title: '제목'.repeat(50), snippet: '발췌'.repeat(100), from: [1] })),
    cited: [{ url: 'https://example.com/60', state: 'listed', ref: ref(60) }],
  }) });
  assert.ok(heavy.web?.sources.some(entry => !('snippet' in entry)), 'the web value did not reach its own limit');
  // A web value the reload rule rejects must not cost the document evidence, whatever its depth.
  const deep = Array.from({ length: 200 }).reduce(value => [value], 0);
  assert.equal(api.normalizeEvidence({ sources: [source(1)], web: { x: deep } }, PRIOR)?.sources.length, 1);
  checkBaseline('evidence-normalize-web', rows);
});

// ---- 64 KiB fitting ----

const LIMIT = 64 * 1024;
// The size check reserves room for both drop counters, which are added after it.
const FIT = LIMIT - Buffer.byteLength(',"itemsDropped":0000000,"sourcesDropped":0000000');

/** Pad source notes until the untrimmed output is exactly `target` bytes, with multi-byte text for most of it. */
function padded(base, target) {
  const input = { ...base, sources: range(5, n => source(n)) };
  let slot = 0;
  const holder = () => input.sources[Math.floor(slot / 20)].notes;
  const add = text => { holder().push(text); slot += 1; };
  const left = () => target - size(api.normalizeEvidence(input, PRIOR));
  while (left() > 1300) add('가'.repeat(400));
  while (left() > 400) add('x'.repeat(100));
  // A first element costs two quotes; later ones also a comma.
  const notes = holder();
  add('x'.repeat(left() - (notes.length ? 3 : 2)));
  assert.equal(left(), 0, 'padding missed the target');
  return { input, grow: () => { notes[notes.length - 1] += 'x'; } };
}

const filled = (count, ch, length) => range(count, () => ch.repeat(length));
const bulky = (n, ch = 'x') => source(n, { notes: filled(20, ch, 400), omitted: filled(20, ch, 300) });
const wideCells = { kind: 'cells', sheet: '시'.repeat(100), range: '범'.repeat(60), row1: 1, row2: 2, col1: 1, col2: 2 };
const longName = `${'名'.repeat(59)}😀${'名'.repeat(139)}`;
const crowded = n => (n % 2 ? source : projectSource)(n, { name: longName, notes: filled(3, '한', 80), omitted: filled(3, '범', 80), notesI18n: [WIRE, null, null], omittedI18n: [null, WIRE, null] });
const wideNote = count => budget({ note: 'n', noteI18n: { key: 'k', args: Object.fromEntries(range(count, n => [`a${n}`, 'k'.repeat(500)])) } });

test('evidence normalization: 64 KiB boundary', () => {
  const { rows, add } = table();
  const base = { items: range(8, c => item(1, c)), cited: [cite(1, 1, { excerpt: '발췌' })] };

  add('one byte under', padded(base, FIT - 1).input);
  const edge = padded(base, FIT);
  const exact = add('exactly at the limit', edge.input);
  assert.equal(size(exact), FIT);
  assert.equal(exact.items.length, 8);
  assert.notEqual(JSON.stringify(exact).length, size(exact), 'the case needs multi-byte text');
  const counted = add('at the limit with incoming counters', { ...edge.input, itemsDropped: 1234567, sourcesDropped: 1234567 });
  assert.equal(counted.items.length, 8);
  const withWeb = add('at the limit with web', { ...edge.input, web: web() });
  assert.equal(withWeb.items.length, 8);
  assert.ok(size(withWeb) > LIMIT);
  edge.grow();
  const over = add('one byte over', edge.input);
  assert.equal(over.items.length, 6);
  assert.equal(over.itemsDropped, 2);

  const noItems = padded({ cited: [cite(1, 1, { excerpt: '발췌', excerptAt: { offset: 1 }, turnId: EARLIER })] }, FIT);
  const kept = add('without items, at the limit', noItems.input);
  assert.ok('excerpt' in kept.cited[0]);
  noItems.grow();
  const stripped = add('without items, one byte over', noItems.input);
  assert.equal(stripped.cited.length, 1);
  assert.ok(!('excerpt' in stripped.cited[0]) && !('excerptAt' in stripped.cited[0]));
  checkBaseline('evidence-normalize-boundary', rows);
});

test('evidence normalization: 64 KiB fitting stages', () => {
  const { rows, add } = table();

  // 1. Only the chunk list is shortened.
  const cells = { ...wideCells, range: 'A1:B2' };
  const first = { sources: [source(1)], items: range(400, c => item(1, c, { loc: cells })), cited: [1, 200, 400].map(c => cite(1, c, { loc: cells, excerpt: '발췌'.repeat(100) })) };
  const trimmed = add('items trimmed', first);
  assert.ok(trimmed.items.length > 0 && trimmed.items.length < 400);
  assert.equal(trimmed.cited.length, 3);
  assert.ok(trimmed.cited.every(entry => 'excerpt' in entry));
  add('items trimmed with incoming counter and cap', { ...first, items: range(410, c => item(1, c, { loc: cells })), itemsDropped: 5 });

  // 2. All chunks go, then the excerpts.
  const second = { sources: [source(1, { notes: filled(20, '가', 400), omitted: filled(20, '나', 300) })], items: range(30, c => item(1, c)),
    cited: range(30, c => cite(1, c, { excerpt: '다'.repeat(400), excerptAt: { offset: 100, line: 2 } })) };
  const bare = add('excerpts removed', second);
  assert.equal(bare.items.length, 0);
  assert.equal(bare.itemsDropped, 30);
  assert.equal(bare.cited.length, 30);
  assert.ok(bare.cited.every(entry => !('excerpt' in entry) && !('excerptAt' in entry)));
  assert.equal(bare.sources[0].notes.length, 20);

  // 3. Trailing citations go.
  const four = range(4, n => bulky(n));
  const third = { sources: four, items: range(30, c => item(1, c)), cited: range(30, c => cite(1, c, { loc: wideCells, excerpt: 'e' })), unknown: ['S9-9'], citedDropped: 2 };
  const popped = add('cited popped', third);
  assert.ok(popped.cited.length > 0 && popped.cited.length < 30);
  assert.equal(popped.citedDropped, 32 - popped.cited.length);
  assert.equal(popped.sources[0].notes.length, 20);

  // 4. Skipped sources go, after every citation.
  const skippedList = range(16, () => skip({ name: '이'.repeat(200), reason: '유'.repeat(300) }));
  const fourth = { sources: four, items: range(5, c => item(1, c)), cited: range(5, c => cite(1, c, { loc: wideCells })), skipped: skippedList, unknown: ['S9-9'], budget: budget() };
  const unskipped = add('skipped deleted', fourth);
  assert.equal(unskipped.skipped, undefined);
  assert.equal(unskipped.cited.length, 0);
  assert.equal(unskipped.citedDropped, 5);
  assert.equal(unskipped.sources[0].notes.length, 20);

  // 5. Notes and omitted ranges are cut to 3 entries of 80.
  const longNotes = [`${'x'.repeat(79)}😀tail`, ...filled(19, '한', 400)];
  const fifth = {
    sources: [
      source(1, { notes: longNotes, omitted: longNotes.map(text => text.slice(0, 300)), notesI18n: range(20, n => (n === 6 ? WIRE : null)), omittedI18n: range(20, n => (n === 6 ? WIRE : null)) }),
      source(2, { notes: longNotes, omitted: longNotes, notesI18n: range(20, n => ({ key: `k${n}` })), omittedI18n: [] }),
      ...range(6, n => bulky(n + 2, n % 2 ? '한' : 'x')),
    ].map(entry => ({ ...entry, name: longName })),
    items: [item()], cited: [cite()], skipped: skippedList,
  };
  const short = add('notes and omitted shortened', fifth);
  assert.equal(short.sources.length, 8);
  assert.ok(short.sources.every(entry => entry.notes.length === 3 && entry.omitted.length === 3));
  assert.equal(short.sources[0].name.length, 200);

  // 6. Notes and omitted ranges are cleared and names cut to 60.
  const sixth = { sources: range(64, crowded), items: [item()], cited: [cite()], skipped: [skip()] };
  const cleared = add('notes cleared and names cut', sixth);
  assert.equal(cleared.sources.length, 64);
  assert.ok(cleared.sources.every(entry => !entry.notes.length && !entry.omitted.length && !('notesI18n' in entry) && !('omittedI18n' in entry)));
  assert.equal(cleared.sources[0].name.length, 59);
  assert.equal(cleared.sourcesDropped, undefined);

  // 7. Trailing sources go. Chunks and citations, including earlier ones, are already gone by now.
  const seventh = { sources: range(64, crowded), items: range(64, s => item(s, 1)), cited: [...range(20, s => cite(s * 3, 1)), cite(64, 2, { turnId: EARLIER })],
    unknown: ['S9-9'], budget: wideNote(100), skipped: [skip()], sourcesDropped: 4 };
  const dropped = add('sources dropped', seventh);
  assert.ok(dropped.sources.length > 0 && dropped.sources.length < 64);
  assert.equal(dropped.sourcesDropped, 68 - dropped.sources.length);
  assert.equal(dropped.cited.length, 0);
  assert.equal(dropped.items.length, 0);

  const none = add('still over the limit without sources', { ...seventh, budget: wideNote(140) });
  assert.equal(none.sources.length, 0);
  assert.ok(size(none) > LIMIT);
  add('over the limit with nothing to remove', { unknown: ['S1-1'], budget: wideNote(140) });
  add('stage seven with web', { ...seventh, web: web() });
  checkBaseline('evidence-normalize-fitting', rows);
});

// ---- Generated inputs ----

/** Small LCG with a fixed seed so that every run builds the same inputs. */
function generator(seed) {
  let state = seed;
  const next = limit => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 16) % limit;
  };
  const pick = list => list[next(list.length)];
  const some = (limit, make) => Array.from({ length: next(limit) }, make);
  return { next, pick, some };
}

function randomInput({ next, pick, some }) {
  const texts = ['', 'a', '노트', 'x\u0000y', '\u0000', '\uD800', 'end\uD800', '😀', 1, null];
  const keys = [null, WIRE, { key: 'k' }, { key: '' }, { key: 'k', args: { a: 'v'.repeat(501) } }];
  const turn = () => pick([undefined, undefined, undefined, EARLIER, EARLIER2, OTHER, null]);
  const loc = () => (next(4) ? PAGE : pick(LOCS));
  const makeSource = () => {
    let value = (next(3) ? source : projectSource)(1 + next(4));
    value.omitted = some(4, () => pick(texts));
    value.notes = some(4, () => pick(texts));
    if (next(2)) value.omittedI18n = Array.from({ length: next(4) ? value.omitted.length : next(4) }, () => pick(keys));
    if (next(2)) value.notesI18n = Array.from({ length: next(4) ? value.notes.length : next(4) }, () => pick(keys));
    if (!next(5)) value = changed(value, pick(Object.keys(value)), pick([MISSING, null, '', 0, -1, 'x']));
    return value;
  };
  const makeCite = () => {
    const value = cite(1 + next(5), 1 + next(4), { loc: loc() });
    if (next(2)) value.excerpt = pick(texts);
    if (next(2)) value.excerptAt = pick([{ offset: 0 }, { offset: 7, line: 2 }, { offset: -1 }, { offset: 3, line: 0 }, null]);
    const turnId = turn();
    if (turnId !== undefined) value.turnId = turnId;
    return value;
  };
  const input = {
    sources: some(6, makeSource),
    items: some(8, () => item(1 + next(5), 1 + next(4), { loc: loc(), chars: pick([0, 10, 10, -1]) })),
    cited: some(6, makeCite),
    unknown: some(5, () => pick(['S1-1', 'S2-3', 'S9-9', 'S01-1', 'x'])),
  };
  for (const name of ['citedDropped', 'itemsDropped', 'sourcesDropped']) if (!next(4)) input[name] = pick([0, 1, 9, -1, '2']);
  if (next(2)) input.skipped = some(4, () => skip({ name: pick(texts), reason: pick(texts), origin: pick(['request', 'project', 'x']), reasonI18n: pick(keys) }));
  if (next(2)) input.budget = budget({ chars: pick([0, 5, -1]), known: pick([true, false, 1]), note: pick(texts), noteI18n: pick(keys) });
  if (!next(4)) input.web = web({ earlier: pick([undefined, [OTHER]]) });
  return input;
}

/** Inputs near or over 64 KiB with a random mix of heavy parts. */
function largeInput({ next, pick }) {
  const ch = () => pick(['x', '가', '😀']);
  const text = length => { const one = ch(); return one.repeat(Math.floor(length / one.length)); };
  const count = 1 + next(pick([4, 12, 64]));
  const notes = pick([0, 2, 5, 20]);
  return {
    sources: range(count, n => source(n, { name: text(20 + next(180)), notes: range(next(notes + 1), () => text(40 + next(360))),
      omitted: range(next(notes + 1), () => text(40 + next(260))) })),
    items: range(next(pick([10, 100, 420])), c => item(1 + next(count), c, { loc: next(3) ? PAGE : wideCells })),
    cited: range(next(34), c => cite(1 + next(count), c, { excerpt: text(next(401)), turnId: pick([undefined, EARLIER]) })),
    skipped: range(next(18), () => skip({ name: text(1 + next(200)), reason: text(1 + next(300)) })),
    budget: next(3) ? budget() : wideNote(next(150)),
    itemsDropped: pick([0, 3]),
  };
}

test('evidence normalization: generated inputs', () => {
  const { rows, add } = table();
  const random = generator(20270102);
  range(250, n => add(`mixed ${n}`, randomInput(random)));
  assert.ok(rows.some(row => row.out !== 'undefined'), 'no generated input produced evidence');
  range(30, n => add(`large ${n}`, largeInput(random)));
  // Keep one short digest per generated case.
  checkBaseline('evidence-normalize-random', rows.map(row => ({ name: row.name, digest: createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 24) })));
});
