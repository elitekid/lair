import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDepcruise } from './depcruise-run.mjs';
import { checkHotspots, limitsPath, measureHotspots, readLimits } from './hotspot-ratchet.mjs';
import { checkText, limitsPath as textLimitsPath, measureText, readLimits as readTextLimits } from './i18n-ratchet.mjs';
import { checkStateWrites, limitsPath as stateWriteLimitsPath, measureStateWrites, readLimits as readStateWriteLimits } from './state-write-ratchet.mjs';
import { checkSharedFunctions, listPath as sharedListPath, measureSharedFunctions, readSharedFunctions } from './shared-functions.mjs';
import { checkTerminalStyleIds } from './terminal-style-ids.mjs';
import { checkEngineIds, checkScheduleLists } from './schedule-lists.mjs';
import { checkDocSize } from './doc-size.mjs';
import { checkThemeTokenCopies } from './theme-token-copies.mjs';
import { checkNotes, readNotes } from './release-notes.mjs';
import { checkWording } from './i18n-wording.mjs';

// Check new layer violations, hotspot and i18n limits, src/shared exports, direct UI state writes, generated terminal styles and themes against the phone contract, summary size and line length (warn on total size), release-notes.json drafts (candidates at packaging), informal Korean, fixed particles after placeholders and Korean/English placeholder mismatches. --lower-limits only lowers caps to current counts.
// Update the dependency baseline manually with depcruise --output-type baseline.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const started = Date.now();

function finish(code) {
  console.log(`걸린 시간: ${Date.now() - started}ms`);
  process.exit(code);
}

if (process.argv.includes('--lower-limits')) {
  const limits = readLimits();
  const lowered = [];
  for (const { file, limit, lines } of measureHotspots()) {
    if (lines < limit) { limits[file] = lines; lowered.push(`${file}: ${limit} → ${lines}`); }
  }
  if (lowered.length) writeFileSync(limitsPath, `${JSON.stringify(limits, null, 2)}\n`);
  // Lower i18n limits without raising any.
  const textLimits = readTextLimits();
  const textLowered = [];
  for (const { folder, limit, count } of measureText()) {
    if (count < limit) { textLimits[folder] = count; textLowered.push(`${folder}: ${limit} → ${count}`); }
  }
  if (textLowered.length) writeFileSync(textLimitsPath, `${JSON.stringify(textLimits, null, 2)}\n`);
  lowered.push(...textLowered);
  // Lower direct UI state write limits too. Keep zero entries at zero.
  const writeLimits = readStateWriteLimits();
  const writeLowered = [];
  for (const { file, count } of measureStateWrites()) {
    if (file in writeLimits && count < writeLimits[file]) { writeLowered.push(`${file}: ${writeLimits[file]} → ${count}`); writeLimits[file] = count; }
  }
  if (writeLowered.length) writeFileSync(stateWriteLimitsPath, `${JSON.stringify(writeLimits, null, 2)}\n`);
  lowered.push(...writeLowered);
  // Remove only deleted shared functions from the list.
  const current = new Set(measureSharedFunctions());
  const recorded = readSharedFunctions();
  const gone = recorded.filter(item => !current.has(item));
  if (gone.length) {
    writeFileSync(sharedListPath, `${JSON.stringify(recorded.filter(item => current.has(item)), null, 2)}\n`);
    lowered.push(`src/shared 함수 목록: ${recorded.length} → ${recorded.length - gone.length}`);
  }
  console.log(lowered.length ? `상한을 내렸어:\n${lowered.join('\n')}` : '내릴 상한이 없어.');
  finish(0);
}

// Check for collisions between phone feature names and desktop guest flags. The handshake merges both lists
// (defaultRuntimeFeatures in runtime.ts), so older desktops with only a guest flag could advertise a missing phone feature.
// Allow overlaps only when the phone action and guest flag shipped together even on older desktops.
const PHONE_FEATURE_OVERLAP_ALLOWED = ['session-project', 'async-questions', 'engine-path'];

function stripTsComments(text) {
  return text.split('\n').map(line => line.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/.*$/, '')).join('\n');
}

function quotedInArray(source, startPattern, label) {
  const start = source.search(startPattern);
  if (start < 0) throw new Error(`${label} 배열을 찾지 못했어`);
  const open = source.indexOf('[', start + source.slice(start).search(/=\s*\[/));
  const closeAt = source.slice(open).search(/\]\s*(?:as const\s*)?;/);
  const close = closeAt < 0 ? -1 : open + closeAt;
  if (open < 0 || close < 0) throw new Error(`${label} 배열 끝을 찾지 못했어`);
  return [...stripTsComments(source.slice(open, close)).matchAll(/'([^']*)'/g)].map(match => match[1]);
}

function checkPhoneFeatureNames() {
  try {
    const read = name => readFileSync(join(root, 'src', 'remote', name), 'utf8');
    const contract = read('phone-contract.ts');
    const phone = new Set([
      ...quotedInArray(contract, /export const BASE_FEATURES = \[/, 'BASE_FEATURES'),
      ...quotedInArray(contract, /export const FEATURES = \[/, 'FEATURES'),
    ]);
    const guest = new Set([...read('shared.ts').matchAll(/GUEST_FEATURE_[A-Z_]+\s*=\s*'([^']*)'/g)].map(match => match[1]));
    for (const name of quotedInArray(read('runtime.ts'), /const HOST_ONLY_FEATURES\b/, 'HOST_ONLY_FEATURES')) guest.add(name);
    const overlap = [...phone].filter(name => guest.has(name) && !PHONE_FEATURE_OVERLAP_ALLOWED.includes(name));
    if (overlap.length) return { ok: false, problem: `폰 기능 이름이 손님 표시와 겹쳐: ${overlap.join(', ')} (src/remote/phone-contract.ts FEATURES 이름을 바꿔 줘)` };
    return { ok: true };
  } catch (error) {
    return { ok: false, problem: `폰 기능 이름 검사를 못 했어: ${error.message}` };
  }
}

let failed = false;

let cruise;
try {
  cruise = runDepcruise(['src', '--config', '.dependency-cruiser.cjs', '--ignore-known', '.dependency-cruiser-known-violations.json', '--output-type', 'err'], { maxBuffer: 64 * 1024 * 1024 });
} catch (error) {
  cruise = { error, status: 1 };
}
if (cruise.error || cruise.status !== 0) {
  failed = true;
  console.error('계층 경계: 새 위반이 있거나 depcruise 가 실패했어.');
  console.error(`${cruise.stdout ?? ''}${cruise.stderr ?? ''}${cruise.error ? cruise.error.message : ''}`.trim());
  console.error('규칙: .dependency-cruiser.cjs. 의도한 변경이면 사람이 baseline 을 직접 다시 만든다.');
} else {
  console.log('계층 경계: 새 위반 없음');
}

const hotspots = checkHotspots({ requireTight: true });
if (!hotspots.ok) {
  failed = true;
  for (const problem of hotspots.problems) console.error(problem);
} else {
  console.log('핫스팟 줄 수: 상한과 같음');
}

const text = checkText({ requireTight: true });
if (!text.ok) {
  failed = true;
  for (const problem of text.problems) console.error(problem);
} else {
  console.log(`다국어 래칫: ${text.results.map(({ folder, count }) => `${folder} ${count}`).join(' · ')} (상한과 같음)`);
}

const wording = checkWording();
if (wording.length) {
  failed = true;
  for (const { kind, at, text: line } of wording) console.error(`화면 문구(${kind}): ${at} ${line}`);
} else {
  console.log('화면 문구: 반말·변수 뒤 고정 조사·한영 변수 불일치 없음');
}

const stateWrites = checkStateWrites({ requireTight: true });
if (!stateWrites.ok) {
  failed = true;
  for (const problem of stateWrites.problems) console.error(problem);
} else {
  console.log(`화면 상태 직접 쓰기: 합계 ${stateWrites.total} (상한과 같음)`);
}

const shared = checkSharedFunctions({ requireTight: true });
if (!shared.ok) {
  failed = true;
  for (const problem of shared.problems) console.error(problem);
} else {
  console.log(`src/shared 함수: ${shared.count}개 (목록과 같음)`);
}

const styleIds = await checkTerminalStyleIds();
if (!styleIds.ok) {
  failed = true;
  console.error(styleIds.problem);
} else {
  console.log('생성물 터미널 모양·테마 목록: 폰 계약과 같음');
}

const scheduleLists = await checkScheduleLists();
if (!scheduleLists.ok) {
  failed = true;
  console.error(scheduleLists.problem);
} else {
  console.log('생성물 예약 형식 목록: 폰 계약과 같음');
}

const engineIds = await checkEngineIds();
if (!engineIds.ok) {
  failed = true;
  console.error(engineIds.problem);
} else {
  console.log('엔진 목록: 폰 계약 = 앱 실행 목록 + 은퇴 엔진');
}

const phoneNames = checkPhoneFeatureNames();
if (!phoneNames.ok) {
  failed = true;
  console.error(phoneNames.problem);
} else {
  console.log(`폰 기능 이름: 손님 표시와 겹침 없음(허용 ${PHONE_FEATURE_OVERLAP_ALLOWED.length})`);
}

const themeCopies = checkThemeTokenCopies();
if (themeCopies.length) {
  failed = true;
  for (const problem of themeCopies) console.error(problem);
} else {
  console.log('꾸민 테마의 원본 토큰 생성물(글자 크기 9·글꼴 목록 2): 원본과 같음');
}

const docSize = checkDocSize();
if (!docSize.ok) {
  failed = true;
  for (const problem of docSize.problems) console.error(problem);
} else {
  const { bytes, lines, longest } = docSize.summary;
  console.log(`STATUS 현재 요약: ${bytes}바이트·${lines}줄·가장 긴 줄 ${longest}자 (상한 안)`);
}
for (const warning of docSize.warnings) console.warn(warning);

let notesProblems;
try { notesProblems = checkNotes(readNotes()); } catch (error) { notesProblems = [`release-notes.json 을 읽지 못했어: ${error.message}`]; }
if (notesProblems.length) {
  failed = true;
  console.error('패치노트(release-notes.json) 초안 검사 실패:');
  for (const problem of notesProblems) console.error(`- ${problem}`);
} else {
  console.log('패치노트(release-notes.json): 초안 검사 통과');
}

finish(failed ? 1 : 0);
