import { svgImageNative } from './checkpoint-native';

/** Maximum reply SVG size to keep the rendering window's data URL within Chromium's length limit. */
export const SVG_LIMIT = 1024 * 1024;

/** XML whitespace (space, tab, CR and LF). */
function space(code: number): boolean { return code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a; }

/** In the first 16 bytes, skip a UTF-8 BOM and whitespace. A leading '<' indicates an SVG candidate. */
export function svgCandidateHead(head: Buffer): boolean {
  let at = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  while (at < head.length && space(head[at])) at++;
  return at < head.length && head[at] === 0x3c;
}

/** Identify rendering candidates without validating XML. */
export function svgImage(bytes: Buffer): { width: number; height: number } | null {
  return svgImageNative(bytes, SVG_LIMIT);
}
