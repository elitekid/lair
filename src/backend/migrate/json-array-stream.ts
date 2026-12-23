// Extract one element at a time from a large top-level JSON array.
// Track depth, strings and escapes byte by byte to find boundaries, then call JSON.parse per element.

/** Byte limit per element. */
export const JSON_ELEMENT_LIMIT = 32 * 1024 * 1024;

export type JsonArrayItem = { value: unknown } | { bad: true } | { tooLarge: true };

const isSpace = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

/**
 * Yield top-level elements in order. Above maxBytes, stop buffering, skip to the element end and yield {tooLarge:true}.
 * Yield {bad:true} for parse failures. Throw if the top level is not an array or the array ends without a closing bracket.
 */
export async function* jsonArrayElements(input: AsyncIterable<Uint8Array>, maxBytes = JSON_ELEMENT_LIMIT): AsyncGenerator<JsonArrayItem> {
  let opened = false; // Whether we have seen '['.
  let started = false; // Whether an element has started.
  let afterComma = false;
  let depth = 0;
  let inString = false;
  let escape = false;
  let overflow = false;
  let size = 0;
  let parts: Buffer[] = [];
  let first = true; // Start of input (skip BOM).

  const finish = (): JsonArrayItem => {
    if (overflow) return { tooLarge: true };
    try { return { value: JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown }; } catch { return { bad: true }; }
  };
  const reset = (): void => { started = false; depth = 0; inString = false; escape = false; overflow = false; size = 0; parts = []; };

  for await (const piece of input) {
    const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
    let i = 0;
    if (first && chunk.length > 0) {
      first = false;
      if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) i = 3;
    }
    let seg = 0; // Start of the current element within this chunk.
    for (; i < chunk.length; i++) {
      const b = chunk[i]!;
      if (!opened) {
        if (isSpace(b)) continue;
        if (b !== 0x5b) throw new Error('top-level JSON is not an array');
        opened = true;
        continue;
      }
      if (!started) {
        if (isSpace(b)) continue;
        if (b === 0x5d) { // ']' ends the array.
          if (afterComma) yield { bad: true };
          return;
        }
        if (b === 0x2c) { yield { bad: true }; afterComma = true; continue; } // Empty element.
        started = true;
        seg = i;
        afterComma = false;
      }
      // Inside an element.
      if (inString) {
        if (escape) escape = false;
        else if (b === 0x5c) escape = true;
        else if (b === 0x22) inString = false;
        continue;
      }
      if (b === 0x22) { inString = true; continue; }
      if (b === 0x5b || b === 0x7b) { depth++; continue; }
      if ((b === 0x5d || b === 0x7d) && depth > 0) { depth--; continue; }
      if (depth === 0 && (b === 0x2c || b === 0x5d)) {
        size += i - seg;
        if (!overflow && size > maxBytes) { overflow = true; parts = []; }
        if (!overflow) parts.push(chunk.subarray(seg, i));
        const item = finish();
        reset();
        yield item;
        if (b === 0x5d) return;
        afterComma = true;
      }
    }
    if (started) { // The element continues in the next chunk.
      size += chunk.length - seg;
      if (!overflow) {
        if (size > maxBytes) { overflow = true; parts = []; } else parts.push(Buffer.from(chunk.subarray(seg))); // Copy because the chunk buffer may be reused.
      }
    }
  }
  throw new Error('JSON array ended before closing');
}
