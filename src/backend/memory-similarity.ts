// Pure topic similarity estimate for candidate and existing memories using only character bigram overlap, without AI calls or disk reads.
import type { CommonMemory } from '../shared/contracts';
import { normalizeMemoryText } from '../shared/common-memory';

/** Similarity requires at least this fraction of candidate bigrams in the existing text */
const MIN_CONTAINMENT = 0.4;
/** and at least this many shared bigrams. */
const MIN_SHARED = 4;

/** Clean whitespace and control characters, normalize to NFC, lowercase and keep only letters and digits before building the character bigram set. */
function bigrams(text: string | undefined): Set<number> {
  const flat = (text ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const grams = new Set<number>();
  let previous = -1;
  for (const char of flat) {
    const code = char.codePointAt(0)!;
    // Pack two Unicode code points into separate 21-bit fields.
    if (previous >= 0) grams.add(previous * 0x200000 + code);
    previous = code;
  }
  return grams;
}

/** Reuse only within one scope of a single list request. Check exact matches only in the owning scope and similarity up to global scope. */
export function memoryComparison(rows: CommonMemory[], scope: CommonMemory['scope'], owner: string | undefined) {
  const same = new Map<string | undefined, CommonMemory[]>();
  const texts = rows.map(row => {
    const text = normalizeMemoryText(row.text);
    if (row.scope === scope && (scope === 'global' || (scope === 'project' ? row.projectId : row.sessionId) === owner)) {
      const matches = same.get(text);
      if (matches) matches.push(row);
      else same.set(text, [row]);
    }
    return text;
  });
  let index: Map<number, number[]> | undefined;
  const counts = new Uint32Array(rows.length);
  function similar(text: string | undefined): CommonMemory | undefined {
    const wanted = bigrams(text);
    if (wanted.size < MIN_SHARED) return undefined;
    if (!index) {
      index = new Map();
      for (let i = 0; i < texts.length; i++) {
        for (const gram of bigrams(texts[i])) {
          const positions = index.get(gram);
          if (positions) positions.push(i);
          else index.set(gram, [i]);
        }
      }
    }
    counts.fill(0);
    for (const gram of wanted) {
      const positions = index.get(gram);
      if (positions) for (const i of positions) counts[i]++;
    }
    // Compare overlap counts because denominators match. Keep the earlier existing row on ties.
    let best = -1;
    for (let i = 0; i < counts.length; i++) {
      if (counts[i] >= MIN_SHARED && (best < 0 || counts[i] > counts[best])) best = i;
    }
    return best >= 0 && counts[best] / wanted.size >= MIN_CONTAINMENT ? rows[best] : undefined;
  }
  return { same, similar };
}
