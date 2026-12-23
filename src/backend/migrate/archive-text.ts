import { join } from 'node:path';

// Desktop and server archive workers both run in a directory next to documents.
function loadArchive(): ((text: string) => string) | undefined {
  try {
    return require(join(__dirname, '..', 'documents', 'native', `bm25-${process.platform}-${process.arch}.node`)).archive;
  } catch { return undefined; }
}

const nativeArchive = loadArchive();

// Archive indexing and search share this transformation.
// Split CJK runs (U+1100–11FF, 3040–30FF, 3130–318F, 3400–4DBF, 4E00–9FFF, AC00–D7AF, F900–FAFF) into overlapping bigrams so unicode61 can find two-character words.
const CJK_RUN = /[ᄀ-ᇿ぀-ヿ㄰-㆏㐀-䶿一-鿿가-힯豈-﫿]+/g;

/** Normalize to NFC, then space-separate overlapping CJK bigrams. Pad runs with spaces and preserve single characters. */
export function indexText(s: string): string {
  return indexNormalizedText(s.normalize('NFC'));
}

/** For NFC-normalized text. All characters in CJK_RUN occupy one UTF-16 code unit. */
export function indexNormalizedText(text: string): string {
  if (text.search(CJK_RUN) === -1) return text;
  // Use the existing path for lone surrogates altered by UTF-8 conversion and inputs over the native size limit.
  if (nativeArchive && !/[\uD800-\uDFFF]/u.test(text)) {
    const result = nativeArchive(text);
    if (result) return result;
  }
  return text.replace(CJK_RUN, run => {
    if (run.length <= 2) return ` ${run} `;
    let out = ' ';
    for (let i = 1; i < run.length; i++) out += run.slice(i - 1, i + 1) + ' ';
    return out;
  });
}
