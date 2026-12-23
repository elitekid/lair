#!/usr/bin/env node
// Collect, compare and merge official skill description translations in src/shared/skill-catalog.json.
// Usage: node scripts/skill-catalog.mjs collect [extra paths ...] | diff | merge <translations.json>
// Supply [{ "engine": "claude", "descHash": "…", "ko": "…", "en": "…" }, …] or { "entries": [...] }. collected.json supplies original text, names and sources.
// Read only SKILL.md and LICENSE from skills. Leave authentication files untouched.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const catalogPath = join(root, 'src/shared/skill-catalog.json');
const workDir = join(root, '.local/skill-catalog');
const collectedPath = join(workDir, 'collected.json');
const missingPath = join(workDir, 'missing.json');
const home = homedir();

// Skip missing source directories. Extra paths come from arguments and default to engine extra.
// Collect only redistributable Apache-2.0 skills. Record omissions and reasons in excluded.
//  - allow lists permitted directories. If absent, licenseCheck requires an Apache LICENSE header. deny maps names to exclusion reasons.
//  - excludedAll explains why an entire source is excluded.
const APACHE = 'Apache-2.0';
const MODIFIED = '이 목록의 한국어·영어 번역과 요약은 Lair 가 만든 수정본이며 원 저작자가 보증하지 않습니다. 라이선스 전문은 licenses/LICENSE-Apache-2.0.txt, 고지는 licenses/skill-catalog-NOTICE.txt 에 있습니다.';
const SOURCES = [
  { id: 'claude-plugins-official', engine: 'claude', label: 'Claude 공식 플러그인 마켓', url: 'https://github.com/anthropics/claude-plugins-official',
    dir: join(home, '.claude/plugins/marketplaces/claude-plugins-official'), plugin: true, license: APACHE,
    notice: `Copyright (c) 2026 Anthropic, PBC. Licensed under the Apache License, Version 2.0. ${MODIFIED}`,
    scopes: [
      { sub: 'plugins', apacheOnly: true, deny: { 'claude-security': '플러그인 LICENSE 가 제3자 배포와 Anthropic 제품 밖 사용을 금지함(배포 금지)' } },
      { sub: 'external_plugins', allow: ['discord', 'fakechat', 'imessage', 'telegram'], denyOthers: '폴더에 LICENSE 가 없거나 저작자가 불분명한 제3자 플러그인(불분명)' },
    ] },
  { id: 'codex-system', engine: 'codex', label: 'Codex 기본 스킬', url: 'https://github.com/openai/codex', dir: join(home, '.codex/skills/.system'), license: APACHE,
    notice: `Each skill folder carries its own Apache-2.0 LICENSE.txt (OpenAI). ${MODIFIED}`,
    scopes: [{ sub: '', allow: ['imagegen', 'openai-docs', 'skill-creator', 'skill-installer'], denyOthers: 'LICENSE.txt 가 없어 라이선스 불분명(review-agent)' }] },
  { id: 'agy-builtin', engine: 'agy', label: 'Antigravity 기본 스킬', url: 'https://antigravity.google', dir: join(home, '.gemini/antigravity-cli/builtin/skills'),
    excludedAll: 'Google 약관이 서비스·소프트웨어의 복사·수정·배포를 허용하지 않음(배포 금지)' },
  { id: 'grok-bundled', engine: 'grok', label: 'Grok 기본 스킬', url: 'https://x.ai', dir: join(home, '.grok/bundled/skills'),
    excludedAll: '번들 스킬에 라이선스 파일이 없고 재배포 허용 조항을 확인하지 못함(불분명)' },
];
/** Check the directory and name against the allowlist. Reject paths outside source directories with a reason. file is the absolute SKILL.md path. */
function sourceVerdict(file) {
  for (const source of SOURCES) {
    const rel = relative(source.dir, file);
    if (rel.startsWith('..') || resolve(rel) === rel) continue;
    if (source.excludedAll) return { ok: false, reason: `${source.id}: ${source.excludedAll}` };
    for (const scope of source.scopes ?? [{ sub: '' }]) {
      const base = join(source.dir, scope.sub);
      const inner = relative(base, file);
      if (inner.startsWith('..')) continue;
      const top = inner.split(/[\\/]/)[0];
      if (scope.deny?.[top]) return { ok: false, reason: `${source.id}: ${scope.deny[top]}` };
      const okName = scope.allow ? scope.allow.includes(top) : scope.apacheOnly ? isApache(join(base, top)) : true;
      return okName ? { ok: true, source } : { ok: false, reason: `${source.id}: ${scope.denyOthers ?? 'Apache-2.0 LICENSE 가 폴더에 없음(불분명)'}` };
    }
  }
  return { ok: false, reason: '허용 표의 어느 출처 폴더 안에도 없음' };
}
/** Check uncollected existing entries by name against source deny and allow lists. */
function sourceVerdictByName(source, name) {
  const skill = name.includes(':') ? name.slice(0, name.indexOf(':')) : name;
  for (const scope of source.scopes ?? [{ sub: '' }]) {
    if (scope.deny?.[skill]) return false;
    if (scope.allow && scope.allow.includes(skill)) return true;
    if (!scope.allow && !scope.apacheOnly) return true;
    if (scope.apacheOnly && isApache(join(source.dir, scope.sub, skill))) return true;
  }
  return false;
}
const MAX_DESCRIPTION = 600; // Match clip in src/backend/skills.ts.
const MAX_DEPTH = 6;

const sha = text => createHash('sha256').update(text).digest('hex');
const clip = value => (value.length > MAX_DESCRIPTION ? value.slice(0, MAX_DESCRIPTION) : value);
const readJson = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

/** Read top-level key: value pairs in YAML front matter (--- … ---), handling quotes, > and | blocks and continuation lines. */
function frontmatter(text) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return {};
  const lines = match[1].split(/\r?\n/);
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const head = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!head) continue;
    const [, key, first] = head;
    const rest = [];
    while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || lines[i + 1] === '')) rest.push(lines[++i]);
    while (rest.length && rest[rest.length - 1] === '') rest.pop();
    const block = /^([>|])[+-]?\d*$/.exec(first.trim());
    if (block) {
      const body = rest.map(line => line.replace(/^[ \t]+/, ''));
      out[key] = block[1] === '|' ? body.join('\n') : body.join(' ').replace(/ {2,}/g, ' ');
      continue;
    }
    const joined = [first, ...rest.map(line => line.trim())].join(' ').trim();
    const quote = joined[0];
    if (quote === '"' && joined.endsWith('"') && joined.length > 1) {
      out[key] = joined.slice(1, -1).replace(/\\(["\\nt\/])/g, (_, ch) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch));
    } else if (quote === "'" && joined.endsWith("'") && joined.length > 1) out[key] = joined.slice(1, -1).replace(/''/g, "'");
    else out[key] = joined;
  }
  return out;
}

function findSkillFiles(dir, depth = 0, out = []) {
  if (depth > MAX_DEPTH) return out;
  let names;
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const item of names) {
    if (item.name === 'node_modules' || item.name === '.git') continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) findSkillFiles(path, depth + 1, out);
    else if (item.name === 'SKILL.md') out.push(path);
  }
  return out;
}

function version(dir) {
  for (let at = dir; at !== dirname(at) && at.startsWith(home); at = dirname(at)) {
    if (existsSync(join(at, '.git'))) {
      try { return execFileSync('git', ['-C', at, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { break; }
    }
  }
  try { return `mtime:${statSync(dir).mtime.toISOString()}`; } catch { return ''; }
}

function license(dir) {
  for (const at of [dir, dirname(dir)]) {
    for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
      const path = join(at, name);
      if (existsSync(path)) {
        const first = readFileSync(path, 'utf8').split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
        return first.slice(0, 80);
      }
    }
  }
  return 'unverified';
}

function isApache(dir) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license.txt']) {
    const path = join(dir, name);
    if (existsSync(path)) return /apache license/i.test(readFileSync(path, 'utf8').slice(0, 400));
  }
  return false;
}

/** Separate allowed and excluded top-level directories within scope. */
function splitScope(base, scope) {
  const allowed = new Set(), excluded = [];
  let dirs;
  try { dirs = readdirSync(base, { withFileTypes: true }).filter(item => item.isDirectory() && !item.name.startsWith('.')).map(item => item.name); } catch { dirs = []; }
  for (const name of dirs) {
    if (!findSkillFiles(join(base, name)).length) continue;
    const label = scope.sub ? `${scope.sub}/${name}` : name;
    if (scope.deny?.[name]) excluded.push({ name: label, reason: scope.deny[name] });
    else if (scope.allow ? scope.allow.includes(name) : scope.apacheOnly ? isApache(join(base, name)) : true) allowed.add(name);
    else excluded.push({ name: label, reason: scope.denyOthers ?? 'Apache-2.0 LICENSE 가 폴더에 없음(불분명)' });
  }
  return { allowed, excluded };
}

function collectSource(source, fetchedAt) {
  const items = [];
  const excluded = [];
  if (source.excludedAll) {
    const skip = findSkillFiles(source.dir).length;
    excluded.push({ name: '*', reason: source.excludedAll, count: skip });
    return { meta: { id: source.id, engine: source.engine, label: source.label, url: source.url, version: version(source.dir), fetchedAt, license: '', notice: '', excluded, found: true, count: 0 }, items };
  }
  for (const scope of source.scopes ?? [{ sub: '' }]) {
    const base = join(source.dir, scope.sub);
    const split = splitScope(base, scope);
    excluded.push(...split.excluded);
    for (const file of findSkillFiles(base)) {
      if (!split.allowed.has(relative(base, file).split(/[\\/]/)[0])) continue;
      let text;
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      const meta = frontmatter(text);
      const folder = basename(dirname(file));
      const name = (meta.name ?? '').trim() || folder;
      const fullDescription = String(meta.description ?? '').trim();
      const description = clip(fullDescription);
      if (!description) continue;
      const names = [name];
      if (source.plugin) {
        const plugin = relative(base, file).split(/[\\/]/)[0];
        names.unshift(`${plugin}:${name}`);
      }
      items.push({ engine: source.engine, source: source.id, name: names[0], names, description, ...(fullDescription !== description ? { fullDescription } : {}), descHash: sha(description), file: relative(source.dir, file) });
    }
  }
  return { meta: { id: source.id, engine: source.engine, label: source.label, url: source.url, version: version(source.dir), fetchedAt, license: source.license ?? license(source.dir), notice: source.notice ?? '', excluded, found: existsSync(source.dir), count: items.length }, items };
}

function collect(extra) {
  const fetchedAt = new Date().toISOString().slice(0, 10);
  const sources = [], items = [];
  const table = SOURCES;
  for (const source of table) {
    if (!existsSync(source.dir)) { sources.push({ id: source.id, engine: source.engine, label: source.label, url: source.url, found: false, count: 0 }); continue; }
    const got = collectSource(source, fetchedAt);
    sources.push(got.meta); items.push(...got.items);
  }
  // For extra paths, accept only eligible SKILL.md files under allowed sources. Skip files already collected.
  for (const dir of extra) {
    const at = resolve(dir);
    for (const file of findSkillFiles(at)) {
      const verdict = sourceVerdict(file);
      if (!verdict.ok) { console.log(`  추가 경로 수집 안 함 ${file}: ${verdict.reason}`); continue; }
      const rel = relative(verdict.source.dir, file);
      if (items.some(item => item.source === verdict.source.id && item.file === rel)) continue;
      const one = collectSource({ ...verdict.source, dir: verdict.source.dir }, fetchedAt).items.find(item => item.file === rel);
      if (one) items.push(one); else console.log(`  추가 경로 수집 안 함 ${file}: 설명이 없거나 허용 폴더가 아님`);
    }
  }
  writeJson(collectedPath, { v: 1, fetchedAt, sources, items });
  console.log(`수집: 출처 ${sources.filter(s => s.found).length}/${sources.length}곳, 스킬 설명 ${items.length}개 → ${relative(root, collectedPath)}`);
  for (const s of sources) {
    console.log(`  ${s.id}: ${s.found ? `${s.count}개` : '폴더 없음'}`);
    for (const ex of s.excluded ?? []) console.log(`    제외 ${ex.name}${ex.count ? `(${ex.count}개)` : ''}: ${ex.reason}`);
  }
}

function diff() {
  const collected = readJson(collectedPath, null);
  if (!collected) { console.error('먼저 collect 를 실행하세요.'); process.exit(1); }
  const catalog = readJson(catalogPath, { v: 1, sources: [], entries: [] });
  const have = new Set(catalog.entries.map(entry => `${entry.engine}|${entry.descHash}`));
  const names = new Map(catalog.entries.map(entry => [`${entry.engine}|${entry.name}`, entry.descHash]));
  const missing = [];
  for (const item of collected.items) {
    if (have.has(`${item.engine}|${item.descHash}`)) continue;
    const old = names.get(`${item.engine}|${item.name}`);
    missing.push({ ...item, reason: old ? 'changed' : 'new' });
  }
  writeJson(missingPath, { v: 1, at: new Date().toISOString(), items: missing });
  const changed = missing.filter(item => item.reason === 'changed').length;
  console.log(`비교: 수집 ${collected.items.length}개 · 목록 ${catalog.entries.length}개 · 번역 필요 ${missing.length}개(새 ${missing.length - changed}, 설명 바뀜 ${changed}) → ${relative(root, missingPath)}`);
}

function merge(file) {
  if (!file) { console.error('사용법: merge <번역 JSON>'); process.exit(1); }
  const input = readJson(resolve(file), null);
  const rows = Array.isArray(input) ? input : input?.entries;
  if (!Array.isArray(rows)) { console.error('번역 JSON 은 배열이거나 entries 배열을 가져야 합니다.'); process.exit(1); }
  const collected = readJson(collectedPath, { items: [], sources: [] });
  const known = new Map();
  const live = new Set(collected.items.map(item => `${item.engine}|${item.descHash}`));
  // Accept stale missing.json entries only when engine|descHash still appears in collected.json.
  for (const item of readJson(missingPath, { items: [] }).items) if (live.has(`${item.engine}|${item.descHash}`)) known.set(`${item.engine}|${item.descHash}`, item);
  for (const item of collected.items) known.set(`${item.engine}|${item.descHash}`, item);
  const catalog = readJson(catalogPath, { v: 1, sources: [], entries: [] });
  // Recheck the allowlist. Reject excluded or unlisted entries and remove existing matches.
  const allowedItem = item => { const file = SOURCES.find(source => source.id === item.source); return Boolean(file && item.file && sourceVerdict(join(file.dir, item.file)).ok); };
  let rejected = 0;
  let added = 0, skipped = 0;
  const used = new Set();
  for (const row of rows) {
    const item = known.get(`${row?.engine}|${row?.descHash}`);
    if (item && !allowedItem(item)) { rejected++; continue; }
    if (!item || typeof row.ko !== 'string' || typeof row.en !== 'string' || !row.ko.trim() || !row.en.trim()) { skipped++; continue; }
    // Replace older descriptions with different hashes for the same engine and name.
    catalog.entries = catalog.entries.filter(entry => !(entry.engine === item.engine && entry.name === item.name));
    catalog.entries.push({ engine: item.engine, name: item.name, source: item.source, descHash: item.descHash, description: item.description, ko: row.ko.trim(), en: row.en.trim() });
    used.add(item.source); added++;
  }
  // Prune excluded or unlisted entries using the collected file with the same hash, falling back to source directory and name.
  let purged = 0;
  const bySource = new Map(SOURCES.map(source => [source.id, source]));
  catalog.entries = catalog.entries.filter(entry => {
    const source = bySource.get(entry.source);
    const found = collected.items.find(item => item.engine === entry.engine && item.descHash === entry.descHash);
    // When both the collected entry and local source directory are missing, remove only explicit deny matches.
    const denied = () => (source.scopes ?? []).some(scope => scope.deny?.[entry.name.includes(':') ? entry.name.slice(0, entry.name.indexOf(':')) : entry.name]);
    const ok = Boolean(source) && !source.excludedAll && (found ? allowedItem(found)
      : existsSync(source.dir) ? sourceVerdictByName(source, entry.name) : !denied());
    if (!ok) purged++;
    return ok;
  });
  for (const meta of collected.sources) {
    if (!used.has(meta.id) && !meta.excluded?.length) continue;
    const { found: _found, count: _count, ...rest } = meta;
    const at = catalog.sources.findIndex(source => source.id === meta.id);
    if (at >= 0) catalog.sources[at] = { ...catalog.sources[at], ...rest }; else catalog.sources.push(rest);
  }
  catalog.entries.sort((a, b) => a.engine.localeCompare(b.engine) || a.name.localeCompare(b.name) || a.descHash.localeCompare(b.descHash));
  catalog.sources.sort((a, b) => a.id.localeCompare(b.id));
  writeJson(catalogPath, catalog);
  console.log(`병합: 제외·허용 밖이라 받지 않은 항목 ${rejected}개 · 기존 목록에서 지운 제외 항목 ${purged}개`);
  console.log(`병합: ${added}개 넣음 · ${skipped}개 건너뜀(수집에 없거나 ko·en 이 비었음) · 목록 ${catalog.entries.length}개`);
}

const [command, ...args] = process.argv.slice(2);
if (command === 'collect') collect(args);
else if (command === 'diff') diff();
else if (command === 'merge') merge(args[0]);
else { console.error('사용법: node scripts/skill-catalog.mjs collect [추가경로 ...] | diff | merge <번역 JSON>'); process.exit(1); }
