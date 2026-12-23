#!/usr/bin/env node
// Validate and finalize versioned release notes using Node built-ins only.
//   check              Validate draft shape, kind, nonblank ko/en, length, version order, dates and forbidden patterns. No item limit on next.
//   check --release    Also require empty next and versions[0].version matching package.json.
//   cut <version> [YYYY-MM-DD]   Move next into a new first entry in versions, clear next and update package.json. Default to today in UTC.
//   body [<version>]   Print GitHub Release Markdown for this version or preview next, with notices first.
// check-structure, build, build-web and make-update-feed use the exports below.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RELEASE_NOTE_KIND_ORDER } from '../src/shared/release-notes.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOTES_PATH = join(ROOT, 'release-notes.json');
const PACKAGE_PATH = join(ROOT, 'package.json');

// src/shared/release-notes.ts defines kinds and ordering for both this script and the UI.
export const KINDS = RELEASE_NOTE_KIND_ORDER;
// Korean headings in order of notices, new features, improvements and fixes.
export const KIND_HEADS = { notice: '알아 둘 것', new: '새 기능', improved: '나아진 점', fixed: '고친 것' };
export const MAX_KO = 140;
export const MAX_EN = 200;
export const MAX_ITEMS = 12;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// Patterns excluded from user-facing text.
const FORBIDDEN = [
  [/\bB-\d+\b/, '내부 번호(B-숫자)'],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i, '커밋 해시처럼 보이는 16진 낱말'],
  [/발행\s*\d/, '발행 순번'],
  [/\brelease\s*\d/i, 'release 순번'],
  [/(^|[^A-Za-z0-9_.\/-])(src|\.local)\//, 'src/·.local/ 경로'],
];

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const length = text => Array.from(text).length;

export function parseVersion(text) {
  const match = typeof text === 'string' ? VERSION_PATTERN.exec(text) : null;
  if (!match) return null;
  const tuple = match.slice(1).map(Number);
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

/** Compare numeric x.y.z tuples (0.10.0 > 0.9.0). Return -1, 0 or 1 for less, equal or greater. Throw on invalid input. */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error(`버전 형식이 x.y.z 가 아니야: ${parseVersion(a) ? b : a}`);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export function validDate(text) {
  const match = typeof text === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(text) : null;
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** List issues for one item with a readable location in where. */
export function checkItem(item, where) {
  if (!isObject(item)) return [`${where}: 항목이 객체가 아니야.`];
  const problems = [];
  if (!KINDS.includes(item.kind)) problems.push(`${where}: kind 는 ${KINDS.join('·')} 중 하나여야 해(지금 ${JSON.stringify(item.kind)}).`);
  for (const [lang, max] of [['ko', MAX_KO], ['en', MAX_EN]]) {
    const text = item[lang];
    if (typeof text !== 'string' || !text.trim()) { problems.push(`${where}: ${lang} 가 비어 있어.`); continue; }
    if (length(text) > max) problems.push(`${where}: ${lang} 가 ${max}자를 넘어(${length(text)}자).`);
    const hasHangul = /[가-힣ㄱ-ㅎㅏ-ㅣ]/.test(text);
    if (lang === 'ko' && !hasHangul) problems.push(`${where}: ko 에 한글이 하나도 없어.`);
    if (lang === 'en' && hasHangul) problems.push(`${where}: en 에 한글이 있어.`);
    for (const [pattern, label] of FORBIDDEN) {
      if (pattern.test(text)) problems.push(`${where}: ${lang} 에 사람용 글에 넣지 않는 ${label} 가 있어.`);
    }
  }
  return problems;
}

/**
 * Validate release-notes.json and return an array of issues, empty on success.
 * With release enabled, also require empty next and versions[0].version == packageVersion.
 */
export function checkNotes(data, { release = false, packageVersion } = {}) {
  if (!isObject(data)) return ['release-notes.json 최상위가 객체가 아니야.'];
  const problems = [];
  const next = data.next;
  if (!isObject(next) || !Array.isArray(next.items)) problems.push('next.items 배열이 없어.');
  else next.items.forEach((item, index) => problems.push(...checkItem(item, `next.items[${index}]`)));
  if (!Array.isArray(data.versions)) return [...problems, 'versions 배열이 없어.'];
  let previous = null;
  data.versions.forEach((entry, index) => {
    const where = `versions[${index}]`;
    if (!isObject(entry)) { problems.push(`${where}: 객체가 아니야.`); return; }
    if (!parseVersion(entry.version)) problems.push(`${where}: version 은 x.y.z 정수 세 칸이어야 해(지금 ${JSON.stringify(entry.version)}).`);
    else {
      if (previous !== null) {
        const order = compareVersions(entry.version, previous);
        if (order === 0) problems.push(`${where}: version ${entry.version} 이 중복이야.`);
        else if (order > 0) problems.push(`${where}: version ${entry.version} 이 앞 판 ${previous} 보다 커(최신이 맨 앞, 내림차순).`);
      }
      previous = entry.version;
    }
    if (!validDate(entry.date)) problems.push(`${where}: date 는 실제 있는 YYYY-MM-DD 여야 해(지금 ${JSON.stringify(entry.date)}).`);
    if (!Array.isArray(entry.items)) problems.push(`${where}: items 배열이 없어.`);
    else {
      if (entry.items.length < 1 || entry.items.length > MAX_ITEMS) problems.push(`${where}: 확정 판 항목은 1~${MAX_ITEMS}개여야 해(지금 ${entry.items.length}개).`);
      entry.items.forEach((item, itemIndex) => problems.push(...checkItem(item, `${where}.items[${itemIndex}]`)));
    }
  });
  if (release) {
    if (Array.isArray(next?.items) && next.items.length > 0) problems.push(`next.items 가 비어 있지 않아(${next.items.length}개). cut 으로 판을 확정해 줘.`);
    const top = data.versions[0];
    if (!top) problems.push('versions 가 비어 있어.');
    else if (top.version !== packageVersion) problems.push(`versions[0].version(${JSON.stringify(top.version)})이 package.json version(${JSON.stringify(packageVersion)})과 달라.`);
  }
  return problems;
}

export function readNotes(path = NOTES_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readPackageVersion(path = PACKAGE_PATH) {
  return JSON.parse(readFileSync(path, 'utf8')).version;
}

/** Group items by kind in policy order, preserving stored order within each kind. */
export function sortItems(items) {
  return KINDS.flatMap(kind => items.filter(item => item.kind === kind));
}

/** Format plain Korean notes for older apps with bracketed kind headings, '- ' bullets and blank lines between groups. */
export function plainNotes(items) {
  const blocks = [];
  for (const kind of KINDS) {
    const rows = items.filter(item => item.kind === kind);
    if (rows.length) blocks.push([`[${KIND_HEADS[kind]}]`, ...rows.map(item => `- ${item.ko}`)].join('\n'));
  }
  return `${blocks.join('\n\n')}\n`;
}

// English headings used only in published GitHub Release bodies.
const KIND_HEADS_EN = { notice: 'Before you update', new: 'New', improved: 'Improved', fixed: 'Fixed' };

/**
 * Start GitHub Release Markdown with one bilingual blockquote when notices exist.
 * Group the remaining items by kind, English first and Korean second.
 */
export function releaseBody(items) {
  const notices = items.filter(item => item.kind === 'notice');
  const blocks = [];
  if (notices.length) {
    blocks.push([`> **${KIND_HEADS_EN.notice} · ${KIND_HEADS.notice}**`, '>', ...notices.flatMap(item => [`> - ${item.en}`, `>   ${item.ko}`])].join('\n'));
  }
  for (const [title, lang, heads] of [["## What's new", 'en', KIND_HEADS_EN], ['## 바뀐 점', 'ko', KIND_HEADS]]) {
    const sections = KINDS.filter(kind => kind !== 'notice').flatMap(kind => {
      const rows = items.filter(item => item.kind === kind);
      return rows.length ? [[`### ${heads[kind]}`, ...rows.map(item => `- ${item[lang]}`)].join('\n')] : [];
    });
    if (sections.length) blocks.push([title, ...sections].join('\n\n'));
  }
  return `${blocks.join('\n\n')}\n`;
}

/** Return finalized versions excluding next for the renderer build constant. Throw if draft validation fails. */
export function confirmedVersions() {
  const data = readNotes();
  const problems = checkNotes(data);
  if (problems.length) throw new Error(`release-notes.json 검사 실패:\n${problems.join('\n')}`);
  return data.versions;
}

/** Supply this esbuild define only to renderer and web bundles. */
export function releaseNotesDefine() {
  return { __LAIR_RELEASE_NOTES__: JSON.stringify(confirmedVersions()) };
}

function fail(lines) {
  for (const line of [].concat(lines)) console.error(line);
  process.exit(1);
}

function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function check(release) {
  let data;
  try { data = readNotes(); } catch (error) { fail(`release-notes.json 을 읽지 못했어: ${error.message}`); }
  const problems = checkNotes(data, { release, packageVersion: release ? readPackageVersion() : undefined });
  if (problems.length) fail([`패치노트 검사 실패(${release ? '공개 후보' : '초안'}):`, ...problems.map(line => `- ${line}`)]);
  console.log(`패치노트 검사 통과(${release ? '공개 후보' : '초안'}): 확정 ${data.versions.length}판 · next ${data.next.items.length}개`);
}

function cut(version, dateArg) {
  if (!parseVersion(version)) fail(`버전은 x.y.z 정수 세 칸이어야 해: ${version ?? '(없음)'}`);
  const date = dateArg ?? new Date().toISOString().slice(0, 10);
  if (!validDate(date)) fail(`날짜는 실제 있는 YYYY-MM-DD 여야 해: ${date}`);
  let data;
  try { data = readNotes(); } catch (error) { fail(`release-notes.json 을 읽지 못했어: ${error.message}`); }
  const before = checkNotes(data);
  if (before.length) fail(['cut 전에 초안 검사부터 통과해야 해:', ...before.map(line => `- ${line}`)]);
  const top = data.versions[0];
  if (top && compareVersions(version, top.version) <= 0) fail(`새 버전 ${version} 이 직전 판 ${top.version} 보다 커야 해.`);
  const items = data.next.items;
  if (items.length < 1 || items.length > MAX_ITEMS) fail(`next 항목은 1~${MAX_ITEMS}개여야 해(지금 ${items.length}개).`);
  // Bump minor (0.x.0) for any new feature and patch for fixes or improvements alone. Reserve major (x.0.0) for formal releases.
  if (top) {
    const [major, minor, patch] = parseVersion(top.version);
    const [nextMajor, nextMinor, nextPatch] = parseVersion(version);
    const hasNew = items.some(item => item.kind === 'new');
    const expected = hasNew ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
    const majorBump = nextMajor > major && nextMinor === 0 && nextPatch === 0;
    if (version !== expected && !majorBump) fail(`P2 버전 규칙: next 에 새 기능이 ${hasNew ? '있으니' : '없으니'} ${expected} 이어야 해(첫 자리를 올리는 정식 출시면 ${major + 1}.0.0). 지금 ${version}.`);
  }
  const updated = { ...data, next: { ...data.next, items: [] }, versions: [{ version, date, items }, ...data.versions] };
  const problems = checkNotes(updated);
  // Preserve package.json formatting by editing only the version line. Reparse and validate before writing both files.
  const packageText = readFileSync(PACKAGE_PATH, 'utf8');
  const updatedPackage = packageText.replace(/^(  "version"\s*:\s*)"[^"]*"/m, `$1${JSON.stringify(version)}`);
  try {
    if (JSON.parse(updatedPackage).version !== version) problems.push('package.json 의 version 줄을 찾아 바꾸지 못했어.');
  } catch (error) { problems.push(`바꾼 package.json 을 읽지 못했어: ${error.message}`); }
  if (problems.length) fail(['cut 결과가 검사에 걸려 아무것도 쓰지 않았어:', ...problems.map(line => `- ${line}`)]);
  writeAtomic(NOTES_PATH, `${JSON.stringify(updated, null, 2)}\n`);
  writeAtomic(PACKAGE_PATH, updatedPackage);
  console.log(`판 ${version}(${date}) 확정: 항목 ${items.length}개를 옮기고 next 를 비웠어. package.json version 도 ${version} 으로 바꿨어.`);
}

/** Print the GitHub Release body for one version or a preview of next to stdout. */
function body(version) {
  let data;
  try { data = readNotes(); } catch (error) { fail(`release-notes.json 을 읽지 못했어: ${error.message}`); }
  const problems = checkNotes(data);
  if (problems.length) fail(['본문 전에 초안 검사부터 통과해야 해:', ...problems.map(line => `- ${line}`)]);
  const items = version === undefined ? data.next.items : data.versions.find(entry => entry.version === version)?.items;
  if (!items) fail(`확정 판에 ${version} 이 없어.`);
  if (!items.length) fail('next 가 비어 있어. 확정 판이면 버전을 적어 줘.');
  process.stdout.write(releaseBody(items));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'check' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--release'))) check(rest.length === 1);
  else if (command === 'cut' && rest.length >= 1 && rest.length <= 2) cut(rest[0], rest[1]);
  else if (command === 'body' && rest.length <= 1) body(rest[0]);
  else fail('사용: node scripts/release-notes.mjs check [--release] | cut <x.y.z> [YYYY-MM-DD] | body [<x.y.z>]');
}
