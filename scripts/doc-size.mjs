import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUMMARY_MAX_BYTES = 6144;
const SUMMARY_LINE_MAX_CHARS = 600;
const STATUS_WARN_BYTES = 150000;
const BUGS_WARN_BYTES = 250000;
const ROADMAP_WARN_BYTES = 200000;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Set LAIR_DOCS_DIR when documentation lives outside the repository.
const docsDir = process.env.LAIR_DOCS_DIR || join(root, 'docs');
const SUMMARY_HEADING = '## 현재 요약';

// Include the summary heading and stop before the next '## ' line. Return null if the heading is absent.
function findSummary(lines) {
  const start = lines.indexOf(SUMMARY_HEADING);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) { end = i; break; }
  }
  return { start, section: lines.slice(start, end) };
}

// Enforce size and line length limits only for the current summary. Warn on total file size.
export function checkDocSize() {
  const problems = [];
  const warnings = [];
  const summary = { bytes: 0, lines: 0, longest: 0 };

  const statusPath = join(docsDir, 'STATUS.md');
  if (existsSync(statusPath)) {
    const text = readFileSync(statusPath, 'utf8');
    const found = findSummary(text.split('\n'));
    if (!found) {
      problems.push(`STATUS 현재 요약: '${SUMMARY_HEADING}' 제목이 없어. 이름을 바꿨으면 scripts/doc-size.mjs 도 같이 고쳐.`);
    } else {
      const { start, section } = found;
      // Count one \n per line, ignoring a possible missing final newline when the summary ends at EOF.
      summary.bytes = section.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1, 0);
      summary.lines = section.length;
      section.forEach((line, index) => {
        const chars = [...line].length;
        if (chars > summary.longest) summary.longest = chars;
        if (chars > SUMMARY_LINE_MAX_CHARS) {
          problems.push(`STATUS 현재 요약 ${start + index + 1}줄: ${chars}자로 한 줄 상한 ${SUMMARY_LINE_MAX_CHARS} 을 넘었어. 상세 내용은 따로 기록하고 한 줄로 줄여.`);
        }
      });
      if (summary.bytes > SUMMARY_MAX_BYTES) {
        problems.unshift(`STATUS 현재 요약: ${summary.bytes}바이트로 상한 ${SUMMARY_MAX_BYTES} 를 넘었어. 덧붙이지 말고 고쳐 쓰고, 끝난 줄은 보관본으로 옮겨.`);
      }
    }
  }

  for (const [file, limit] of [['STATUS.md', STATUS_WARN_BYTES], ['BUGS.md', BUGS_WARN_BYTES], ['ROADMAP.md', ROADMAP_WARN_BYTES]]) {
    const path = join(docsDir, file);
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path).length;
    if (bytes > limit) warnings.push(`문서 크기 경고: ${file} ${bytes}바이트(기준 ${limit}). 끝난 줄·고친 항목을 보관본으로 옮길 때가 됐어.`);
  }

  return { ok: problems.length === 0, problems, warnings, summary };
}
