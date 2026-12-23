/**
 * Identify local reply SVG candidates for rendering without validating SVG or XML.
 * Desktop rendering filters malformed SVGs as blank images. Rely on the render timeout without counting elements or use depth.
 * Keep processing linear on large inputs using only indexOf and single passes.
 */

/** Maximum reply SVG size to keep the rendering window's data URL within Chromium's length limit. */
export const SVG_LIMIT = 1024 * 1024;

/** Default render size (CSS default 300×150). */
const DEFAULT_BOX = { width: 300, height: 150 };
/** Long and short side limits. */
const MAX_RATIO = 20;

/** XML whitespace (space, tab, CR and LF). */
function space(code: number): boolean { return code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a; }

/** In the first 16 bytes, skip a UTF-8 BOM and whitespace. A leading '<' indicates an SVG candidate. */
export function svgCandidateHead(head: Buffer): boolean {
  let at = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  while (at < head.length && space(head[at])) at++;
  return at < head.length && head[at] === 0x3c;
}

/** Finite positive numbers only. */
function positive(value: number): number | undefined { return Number.isFinite(value) && value > 0 ? value : undefined; }

/** Accept only unitless or px width and height attributes. */
function length(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  const number = text.endsWith('px') ? text.slice(0, -2) : text;
  return /^[0-9.eE+-]+$/.test(number) ? positive(Number(number)) : undefined;
}

/** Return the rendering aspect ratio for candidate SVG text, otherwise null. */
export function svgImage(bytes: Buffer): { width: number; height: number } | null {
  if (!bytes.length || bytes.length > SVG_LIMIT) return null;
  let text: string;
  // The decoder strips one leading BOM (ignoreBOM defaults to false).
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  // Block entity expansion bombs before rendering.
  if (/<!entity/i.test(text)) return null;
  const end = text.length;
  // Repeatedly skip prolog whitespace, XML declarations, processing instructions, comments and DOCTYPE without an internal subset. Reject missing closing delimiters.
  let at = 0;
  for (;;) {
    while (at < end && space(text.charCodeAt(at))) at++;
    if (text.startsWith('<?', at)) {
      const close = text.indexOf('?>', at + 2);
      if (close < 0) return null;
      at = close + 2;
    } else if (text.startsWith('<!--', at)) {
      const close = text.indexOf('-->', at + 4);
      if (close < 0) return null;
      at = close + 3;
    } else if (text.startsWith('<!DOCTYPE', at)) {
      const close = text.indexOf('>', at + 9);
      if (close < 0 || text.slice(at, close).includes('[')) return null;
      at = close + 1;
    } else break;
  }
  if (!text.startsWith('<svg', at)) return null;
  at += 4;
  if (at >= end || !(space(text.charCodeAt(at)) || text[at] === '>' || text[at] === '/')) return null;
  // Scan root attributes once to the first unquoted '>'. Keep only the first occurrence of each name.
  let viewBox: string | undefined;
  let width: string | undefined;
  let height: string | undefined;
  for (;;) {
    while (at < end && space(text.charCodeAt(at))) at++;
    if (at >= end) return null;
    if (text[at] === '>') break;
    if (text[at] === '/') { at++; continue; }
    const nameStart = at;
    while (at < end && !space(text.charCodeAt(at)) && text[at] !== '=' && text[at] !== '>' && text[at] !== '/') at++;
    const name = text.slice(nameStart, at);
    while (at < end && space(text.charCodeAt(at))) at++;
    if (text[at] !== '=') continue;
    at++;
    while (at < end && space(text.charCodeAt(at))) at++;
    let value: string;
    const quote = text[at];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, at + 1);
      if (close < 0) return null;
      value = text.slice(at + 1, close);
      at = close + 1;
    } else {
      const valueStart = at;
      while (at < end && !space(text.charCodeAt(at)) && text[at] !== '>') at++;
      value = text.slice(valueStart, at);
    }
    if (name === 'viewBox') viewBox ??= value;
    else if (name === 'width') width ??= value;
    else if (name === 'height') height ??= value;
  }
  // Prefer viewBox. If absent or unusable require both width and height, otherwise default to 300×150.
  let box: { width: number; height: number } | undefined;
  const parts = viewBox?.trim().split(/[\s,]+/);
  if (parts?.length === 4) {
    const w = positive(Number(parts[2]));
    const h = positive(Number(parts[3]));
    if (w !== undefined && h !== undefined) box = { width: w, height: h };
  }
  if (!box) {
    const w = length(width);
    const h = length(height);
    box = w !== undefined && h !== undefined ? { width: w, height: h } : { ...DEFAULT_BOX };
  }
  if (box.width > box.height * MAX_RATIO) box.width = box.height * MAX_RATIO;
  else if (box.height > box.width * MAX_RATIO) box.height = box.width * MAX_RATIO;
  return box;
}
