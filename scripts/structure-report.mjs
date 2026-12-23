import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDepcruise } from './depcruise-run.mjs';
import { countLines, measureHotspots } from './hotspot-ratchet.mjs';

// Report structural metrics in Markdown tables using only Node built-ins and Git. Run node scripts/structure-report.mjs [--since "60 days ago"].
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const started = Date.now();
const sinceIndex = process.argv.indexOf('--since');
const since = sinceIndex > 0 ? process.argv[sinceIndex + 1] : '60 days ago';
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|cjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = walk(join(root, 'src')).map(full => ({ file: relative(root, full).split(sep).join('/'), lines: countLines(readFileSync(full, 'utf8')) }));
const totalLines = files.reduce((sum, f) => sum + f.lines, 0);
const folders = new Map();
for (const { file, lines } of files) {
  const parts = file.split('/');
  const key = parts.length > 2 ? `src/${parts[1]}` : 'src';
  folders.set(key, (folders.get(key) ?? 0) + lines);
}

const head = git('log', '-1', '--format=%h %cs').trim();
const out = [`커밋 ${head.split(' ')[0]} · ${head.split(' ')[1]}`, ''];
out.push('## 규모', '', `src 파일 ${files.length}개, 총 ${totalLines}줄`, '');
out.push('## 폴더별 줄', '', table(['폴더', '줄'], [...folders].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, String(v)])), '');
out.push('## 줄 상위 15', '', table(['파일', '줄'], [...files].sort((a, b) => b.lines - a.lines).slice(0, 15).map(f => [f.file, String(f.lines)])), '');
out.push('## 핫스팟 줄 수와 상한', '', table(['파일', '줄', '상한'], measureHotspots().map(h => [h.file, String(h.lines), String(h.limit)])), '');

// List files changed per commit, excluding merges (--no-merges).
function commitsSince(spec, paths = ['src']) {
  const raw = git('log', '--no-merges', `--since=${spec}`, '--name-only', '--format=@@%H', '--', ...paths);
  return raw.split('@@').slice(1).map(block => block.split('\n').slice(1).filter(Boolean));
}

const recent = new Map();
for (const changed of commitsSince('30 days ago')) for (const f of new Set(changed)) recent.set(f, (recent.get(f) ?? 0) + 1);
out.push('## 최근 30일 파일별 커밋 수 상위 15 (--no-merges)', '', table(['파일', '커밋'], [...recent].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([f, n]) => [f, String(n)])), '');

// Count joint changes only for the first three baseline hotspots (service, contracts and main process). The two browser files have line caps only.
const hot = measureHotspots().map(h => h.file).slice(0, 3);
const [a, b, c] = hot;
const sets = commitsSince(since, hot).map(changed => new Set(changed));
const has = (set, f) => set.has(f);
const pairs = [[a, b], [a, c], [b, c]];
const rows = pairs.map(([x, y]) => {
  const both = sets.filter(s => has(s, x) && has(s, y)).length;
  const any = sets.filter(s => has(s, x) || has(s, y)).length;
  return [`${x} + ${y}`, String(both), String(any), pct(both, any)];
});
const all = sets.filter(s => hot.every(f => has(s, f))).length;
const anyAll = sets.filter(s => hot.some(f => has(s, f))).length;
rows.push(['세 파일 모두', String(all), String(anyAll), pct(all, anyAll)]);
out.push(`## 핫스팟 함께 바뀐 수 (since ${since}, --no-merges)`, '', table(['묶음', '함께', '하나라도', '비율'], rows), '');

// Compare all depcruise violations with the baseline to identify new ones because --ignore-known JSON omits baseline labels.
const cycleNames = v => (v.cycle ?? []).map(step => (typeof step === 'string' ? step : step.name));
const cycleSet = v => [...new Set([v.from, v.to, ...cycleNames(v)])].sort().join('\n');
const violationKey = v => (v.rule.name === 'no-circular' ? `no-circular\n${cycleSet(v)}` : `${v.rule.name}\n${v.from}\n${v.to}`);
try {
  const run = runDepcruise(['src', '--config', '.dependency-cruiser.cjs', '--output-type', 'json'], { maxBuffer: 512 * 1024 * 1024 });
  if (run.error) throw run.error;
  const violations = JSON.parse(run.stdout).summary.violations;
  const known = JSON.parse(readFileSync(join(root, '.dependency-cruiser-known-violations.json'), 'utf8'));
  const knownKeys = new Set(known.map(violationKey));
  const frozen = violations.filter(v => knownKeys.has(violationKey(v)));
  const fresh = violations.filter(v => !knownKeys.has(violationKey(v)));
  const cycles = new Set(violations.filter(v => v.rule.name === 'no-circular').map(cycleSet));
  const byRule = new Map();
  for (const v of violations) {
    const row = byRule.get(v.rule.name) ?? [0, 0];
    row[knownKeys.has(violationKey(v)) ? 0 : 1] += 1;
    byRule.set(v.rule.name, row);
  }
  out.push('## 경계 위반 (depcruise)', '', table(['구분', '수'], [['동결된 위반', String(frozen.length)], ['새 위반', String(fresh.length)], ['순환(구성 파일 집합 수, SCC 수 아님)', String(cycles.size)]]), '');
  out.push(table(['규칙', '동결 수', '새 수'], [...byRule].sort().map(([k, [f, n]]) => [k, String(f), String(n)])), '');
} catch (error) {
  out.push('## 경계 위반 (depcruise)', '', `측정하지 못했어: ${error.message}`, '');
}

// Count files mentioning each newly added request kind.
function requestKinds(text) {
  const kinds = new Set();
  const lines = text.split('\n');
  const start = lines.findIndex(line => line.startsWith('export type AppRequest ='));
  if (start < 0) return kinds;
  for (let i = start; i < lines.length; i += 1) {
    // Members may have indented comments between them, so stop at the next unindented declaration.
    if (i > start && lines[i].trim() !== '' && !/^\s/.test(lines[i])) break;
    for (const m of lines[i].matchAll(/kind:\s*'([^']+)'/g)) kinds.add(m[1]);
  }
  return kinds;
}
function gitTry(...args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout : '';
}
const median = values => {
  if (!values.length) return '-';
  const s = [...values].sort((x, y) => x - y);
  const mid = s.length >> 1;
  return String(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
};
const range = values => (values.length ? `${Math.min(...values)}~${Math.max(...values)}` : '-');
try {
  const hashes = git('log', '--no-merges', `--since=${since}`, '--format=%H', '--', 'src/shared/contracts.ts').split('\n').filter(Boolean);
  const perCommit = [];
  for (const h of hashes) {
    const now = requestKinds(gitTry('show', `${h}:src/shared/contracts.ts`));
    const before = requestKinds(gitTry('show', `${h}^:src/shared/contracts.ts`));
    const added = [...now].filter(k => !before.has(k));
    if (!added.length) continue;
    const diff = gitTry('show', '-U0', '--format=', '-M', h, '--', 'src');
    const matched = new Set();
    let current = null;
    for (const line of diff.split('\n')) {
      if (line.startsWith('diff --git ')) { current = line.slice(line.lastIndexOf(' b/') + 3); continue; }
      if (!current || matched.has(current)) continue;
      if (!/^[+-]/.test(line) || line.startsWith('+++') || line.startsWith('---')) continue;
      if (added.some(k => line.includes(`'${k}'`) || line.includes(`"${k}"`))) matched.add(current);
    }
    perCommit.push({ kinds: added.length, files: matched.size });
  }
  const all = perCommit.map(c => c.files);
  const single = perCommit.filter(c => c.kinds === 1).map(c => c.files);
  out.push(`## 요청 kind 추가당 kind 가 등장한 파일 수 (since ${since}, --no-merges)`, '', table(['구분', '커밋', '중앙값', '범위(최소~최대)'], [
    ['kind 추가 커밋 전체', String(all.length), median(all), range(all)],
    ['kind 1개 추가 커밋', String(single.length), median(single), range(single)],
  ]), '');
} catch (error) {
  out.push('## 요청 kind 추가당 kind 가 등장한 파일 수', '', `측정하지 못했어: ${error.message}`, '');
}

out.push(`걸린 시간: ${Date.now() - started}ms`);
console.log(out.join('\n'));
