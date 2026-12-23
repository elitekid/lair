// Pure search rules shared by the input's @ picker, command palette and quick open.
// All whitespace-separated words must match in any order. Support Hangul initials and a final syllable still being composed.

const CHOSEONG = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const SYLLABLE_FIRST = 0xac00;
const SYLLABLE_LAST = 0xd7a3;

/** Once per query, normalize to NFC, lowercase, split on whitespace and discard empty words. */
export function searchTokens(query: string): string[] {
  return normalized(query).split(/\s+/).filter(Boolean);
}

/** Normalize to NFC only for non-ASCII input, then lowercase. */
export function normalized(text: string): string {
  return (/[^\x00-\x7f]/.test(text) ? text.normalize('NFC') : text).toLocaleLowerCase();
}

// Final consonant order (0 for none) and compound final pairs. An IME may temporarily attach the next initial as the current final.
const JONGSEONG = ' ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ';
const COMPOUND: Record<string, string> = { 'ㄳ': 'ㄱㅅ', 'ㄵ': 'ㄴㅈ', 'ㄶ': 'ㄴㅎ', 'ㄺ': 'ㄹㄱ', 'ㄻ': 'ㄹㅁ', 'ㄼ': 'ㄹㅂ', 'ㄽ': 'ㄹㅅ', 'ㄾ': 'ㄹㅌ', 'ㄿ': 'ㄹㅍ', 'ㅀ': 'ㄹㅎ', 'ㅄ': 'ㅂㅅ' };

const isSyllable = (code: number) => code >= SYLLABLE_FIRST && code <= SYLLABLE_LAST;
const choOf = (code: number) => (isSyllable(code) ? Math.floor((code - SYLLABLE_FIRST) / 588) : -1);
const jongOf = (code: number) => (code - SYLLABLE_FIRST) % 28;
/** Do the initial consonant and vowel match? */
const sameHead = (a: number, b: number) => Math.floor((a - SYLLABLE_FIRST) / 28) === Math.floor((b - SYLLABLE_FIRST) / 28);

/**
 * Match the possibly unfinished last syllable mine against code followed by next.
 * With no typed final, allow any final. Otherwise also allow a final to move to the next initial or match the first part of a compound final.
 */
function sameLast(mine: number, code: number, next: number): boolean {
  if (!isSyllable(code) || !sameHead(mine, code)) return false;
  const j = jongOf(mine);
  if (j === 0) return true;
  const have = jongOf(code);
  const pair = COMPOUND[JONGSEONG[have]];
  if (pair && JONGSEONG.indexOf(pair[0]) === j) return true;
  const split = COMPOUND[JONGSEONG[j]];
  const rest = split ? JONGSEONG.indexOf(split[0]) : 0;
  const moved = split ? split[1] : JONGSEONG[j];
  return have === rest && choOf(next) === CHOSEONG.indexOf(moved);
}

/** Match token character k against code followed by next. Initials match syllables starting with them and the last character uses sameLast. */
function same(token: string, k: number, code: number, next: number): boolean {
  const mine = token.charCodeAt(k);
  if (mine === code) return true;
  const cho = CHOSEONG.indexOf(token[k]);
  if (cho >= 0) return choOf(code) === cho;
  return k === token.length - 1 && isSyllable(mine) && sameLast(mine, code, next);
}

/** Can native indexOf handle character k? Exclude standalone initials and a trailing Hangul syllable. */
const plain = (token: string, k: number) => CHOSEONG.indexOf(token[k]) < 0 && !(k === token.length - 1 && isSyllable(token.charCodeAt(k)));

/** First match for token character k in text starting at from, or -1. */
function charIndex(text: string, token: string, k: number, from: number): number {
  if (plain(token, k)) return text.indexOf(token[k], from);
  for (let at = from; at < text.length; at += 1) if (same(token, k, text.charCodeAt(at), text.charCodeAt(at + 1))) return at;
  return -1;
}

/** Use native indexOf for tokens without jamo or a final syllable under composition. */
function simpleToken(token: string): boolean {
  for (let k = 0; k < token.length; k += 1) if (!plain(token, k)) return false;
  return true;
}

/** First contiguous token match in the text, or -1. Use native indexOf for simple tokens without jamo or composing characters. */
function indexOfToken(text: string, token: string, simple = simpleToken(token)): number {
  if (simple) return text.indexOf(token);
  for (let start = 0; start + token.length <= text.length; start += 1) {
    let k = 0;
    while (k < token.length && same(token, k, text.charCodeAt(start + k), text.charCodeAt(start + k + 1))) k += 1;
    if (k === token.length) return start;
  }
  return -1;
}

/** Score a substring as 1000 minus its position, otherwise score an ordered subsequence with adjacency bonuses. Return -1 on a miss. */
function tokenScore(text: string, token: string): number {
  const at = indexOfToken(text, token);
  if (at !== -1) return 1000 - at;
  let from = 0, total = 0, streak = 0;
  for (let k = 0; k < token.length; k += 1) {
    const index = charIndex(text, token, k, from);
    if (index === -1) return -1;
    streak = index === from ? streak + 1 : 0;
    total += 1 + streak;
    from = index + 1;
  }
  return total;
}

/** Sum word scores in any order. Return -1 for any miss and 0 for no words. */
export function matchScore(tokens: readonly string[], text: string): number {
  if (!tokens.length) return 0;
  return normalizedMatchScore(tokens, normalized(text));
}

/** Reuse normalized text to score the same target across queries. */
export function normalizedMatchScore(tokens: readonly string[], target: string): number {
  let total = 0;
  for (const token of tokens) {
    const value = tokenScore(target, token);
    if (value < 0) return -1;
    total += value;
  }
  return total;
}

/** Sum path scores, favoring filename matches, contiguous matches and shorter paths. Return -1 for any miss and 0 for no words. */
export function pathMatchScore(tokens: readonly string[], path: string): number {
  return pathScore(tokens, tokens.map(simpleToken), path);
}

/** Score many paths for one query without repeating per-word character checks for each path. Scores match pathMatchScore. */
export function pathMatcher(tokens: readonly string[]): (path: string) => number {
  const simple = tokens.map(simpleToken);
  return path => pathScore(tokens, simple, path);
}

function pathScore(tokens: readonly string[], simple: readonly boolean[], path: string): number {
  if (!tokens.length) return 0;
  const lower = normalized(path);
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  let total = 0;
  for (let t = 0; t < tokens.length; t += 1) {
    const token = tokens[t];
    const idx = indexOfToken(name, token, simple[t]);
    if (idx >= 0) {
      total += 1000 - idx * 2 - lower.length * 0.01 + (idx === 0 ? 100 : 0);
      continue;
    }
    let score = 0, at = 0, run = 0;
    for (let k = 0; k < token.length; k += 1) {
      const found = charIndex(lower, token, k, at);
      if (found < 0) return -1;
      run = found === at ? run + 1 : 0;
      score += 10 + run * 5 - Math.min(found - at, 10);
      at = found + 1;
    }
    total += score - lower.length * 0.01;
  }
  return total;
}
