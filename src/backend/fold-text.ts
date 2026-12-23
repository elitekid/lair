/**
 * Letters that the case-insensitive search treats as equal although toLowerCase leaves them apart.
 * Each pair is a letter and the one it becomes.
 */
const FOLDED = new Map(['ſs', 'µμ', '\u0345ι', '\u1fbeι', '\u1fd3\u0390', 'ϐβ', 'ϵε', 'ϑθ', 'ϰκ', 'ϖπ', 'ϱρ', 'ςσ', 'ϕφ', '\u1fe3\u03b0', 'ᲀв', 'ᲁд', 'ᲂо', 'ᲃс', 'ᲄт', 'ᲅт',
  'ᲆъ', 'ᲇѣ', 'ᲈꙋ', 'ẛṡ', 'ﬅﬆ'].map(pair => [pair[0], pair[1]]));
const SPECIAL = new RegExp(`[${[...FOLDED.keys()].join('')}]`, 'g');

/** One spelling for texts that differ only in case, so an exact search finds at least what a case-insensitive pattern finds. */
export function foldText(text: string): string {
  return text.toLowerCase().replace(SPECIAL, letter => FOLDED.get(letter)!);
}
