import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserCall } from '../../shared/preview-agent';

export const EVAL_VALUE_BYTES = 6 * 1024;
export const EVAL_ERROR_BYTES = 1024;

/**
 * Serialize in-page with depth 4, 50 entries per array or object and 6 KB per string and overall. Label cycles, functions, DOM nodes, Symbol and BigInt by type.
 * Use concatenation to avoid backticks and substitutions inside the template.
 */
const evalSerializer = (language: BrowserCall['language']): string =>
  `function (value) {
  var MAX_TEXT = 6144, MAX_ITEMS = 50, MAX_DEPTH = 4, used = 0, seen = [];
  var W = ${JSON.stringify({ fn: engineText(RT.evalFunction, language), node: engineText(RT.evalNode, language), cycle: engineText(RT.evalCycle, language),
    size: engineText(RT.evalSize, language), items: engineText(RT.evalItemsCut, language), keys: engineText(RT.evalKeysCut, language),
    unreadable: engineText(RT.evalUnreadable, language), none: engineText(RT.evalNoValue, language), textCut: engineText(RT.evalTextCut, language) })};
  function fmt(s, a, b) { return s.split('{a}').join(String(a)).split('{b}').join(String(b)); }
  function clip(s) { s = String(s); return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT).replace(/[\\uD800-\\uDBFF]$/, '') + '…' : s; }
  function kindOf(v) { try { return Object.prototype.toString.call(v).slice(8, -1); } catch (e) { return 'Object'; } }
  function walk(v, depth) {
    if (used > MAX_TEXT) return '"…"';
    var out = one(v, depth);
    used += out.length;
    return out;
  }
  function one(v, depth) {
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    var t = typeof v;
    if (t === 'string') return JSON.stringify(clip(v));
    if (t === 'number' || t === 'boolean') return String(v);
    if (t === 'bigint') return '"[BigInt]"';
    if (t === 'symbol') return '"[Symbol]"';
    if (t === 'function') return '"' + fmt(W.fn, clip(v.name || '')) + '"';
    try {
      if (typeof Node !== 'undefined' && v instanceof Node) return '"' + fmt(W.node, clip(v.nodeName)) + '"';
      if (typeof Window !== 'undefined' && v instanceof Window) return '"[Window]"';
    } catch (e) { /* Continue. */ }
    if (seen.indexOf(v) >= 0) return '"' + W.cycle + '"';
    var kind = kindOf(v);
    if (kind === 'Date') { try { return JSON.stringify(v.toISOString()); } catch (e) { return '"[Date]"'; } }
    if (kind === 'RegExp') return JSON.stringify(clip(v));
    if (kind === 'Error') return JSON.stringify(clip(v.name + ': ' + v.message));
    if (kind === 'Promise' || kind === 'WeakMap' || kind === 'WeakSet') return '"[' + kind + ']"';
    if (kind === 'Map' || kind === 'Set') return '"' + fmt(W.size, kind, v.size) + '"';
    if (depth >= MAX_DEPTH) return '"[' + kind + ']"';
    seen.push(v);
    try {
      var parts = [], i;
      if (Array.isArray(v)) {
        for (i = 0; i < v.length && i < MAX_ITEMS; i++) parts.push(walk(v[i], depth + 1));
        if (v.length > MAX_ITEMS) parts.push('"' + fmt(W.items, v.length, MAX_ITEMS) + '"');
        return '[' + parts.join(',') + ']';
      }
      var keys = Object.keys(v);
      for (i = 0; i < keys.length && i < MAX_ITEMS; i++) {
        var item;
        try { item = walk(v[keys[i]], depth + 1); } catch (e) { item = '"' + W.unreadable + '"'; }
        parts.push(JSON.stringify(clip(keys[i])) + ':' + item);
      }
      if (keys.length > MAX_ITEMS) parts.push('"…":"' + fmt(W.keys, keys.length, MAX_ITEMS) + '"');
      return '{' + parts.join(',') + '}';
    } finally { seen.pop(); }
  }
  if (value === undefined) return W.none;
  var text = walk(value, 0);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT).replace(/[\\uD800-\\uDBFF]$/, '') + fmt(W.textCut, text.length) : text;
}`;
export const cutBytes = (value: string, limit: number): string => Buffer.byteLength(value) <= limit ? value : `${Buffer.from(value).subarray(0, limit).toString('utf8').replace(/�+$/, '')}…`;

/**
 * Catch evaluation errors, promise rejections and serialization failures in-page. Return one JSON string ({ ok, text }, at most 6 KB UTF-8).
 * Count bytes directly so changes to the page's TextEncoder cannot affect the limit.
 */
export function evalWrapper(expression: string, language: BrowserCall['language']): string {
  return `(async () => {
    var LIMIT = ${EVAL_VALUE_BYTES}, ERR = ${EVAL_ERROR_BYTES};
    var W = ${JSON.stringify({ packCut: engineText(RT.evalPackCut, language), errorUnreadable: engineText(RT.evalErrorUnreadable, language) })};
    function bytes(s) {
      var n = 0;
      for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (c < 0x80) n += 1; else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
        else n += 3;
      }
      return n;
    }
    function cut(s, limit) {
      s = String(s);
      if (s.length > limit) s = s.slice(0, limit);
      if (bytes(s) <= limit) return s;
      var lo = 0, hi = s.length;
      while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (bytes(s.slice(0, mid)) <= limit) lo = mid; else hi = mid - 1; }
      var out = s.slice(0, lo), last = out.charCodeAt(out.length - 1);
      return last >= 0xd800 && last < 0xdc00 ? out.slice(0, -1) : out;
    }
    function pack(ok, text) {
      text = String(text);
      var total = text.length, room = LIMIT - 64;
      for (var round = 0; round < 12; round++) {
        var body = bytes(text) > room ? cut(text, room) + W.packCut.split('{a}').join(String(total)) : text;
        var out = JSON.stringify({ ok: ok, text: body });
        if (bytes(out) <= LIMIT) return out;
        room = Math.max(0, room - (bytes(out) - LIMIT) - 16);
      }
      return JSON.stringify({ ok: ok, text: '…' });
    }
    try {
      var v = await (0, eval)(${JSON.stringify(expression)});
      return pack(true, (${evalSerializer(language)})(v));
    } catch (e) {
      var text;
      try { text = cut((e && e.name ? e.name : 'Error') + ': ' + (e && e.message !== undefined ? e.message : e), ERR); } catch (inner) { text = W.errorUnreadable; }
      return pack(false, text);
    }
  })()`;
}
