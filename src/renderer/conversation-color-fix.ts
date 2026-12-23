// Adjust user colors (#rrggbb) per theme.
// Preserve OKLCH hue using Björn Ottosson's matrices. Raise lightness for dark themes and lower it for light themes in 0.01 steps. Reduce chroma by 0.005 until within sRGB.
// Use the first WCAG contrast of at least 4.6. Keep passing originals and fall back to the highest contrast found.
// Cache hex to {dark, light} in a Map to avoid per-row computation. Clear above 128 entries.

import { CONVERSATION_HEX_PATTERN } from '../shared/conversation-color.js';

export interface ConversationColorFixed { dark: string; light: string }

const MIN_RATIO = 4.6;
const L_STEP = 0.01;
const C_STEP = 0.005;
const CACHE_MAX = 128;
const FALLBACK: ConversationColorFixed = { dark: '#979fab', light: '#575e69' };

type Rgb = [number, number, number];

const DARK = { bg: '#161b22', raised: '#21262d', tint: 0.2, ink: '#0d1117' };
const LIGHT = { bg: '#f2f2f0', raised: '#e7e7e3', tint: 0.16 };

function toRgb(hex: string): Rgb {
  return [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
}

function toHex(rgb: Rgb): string {
  return `#${rgb.map(value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('')}`;
}

function toLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function fromLinear(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return 255 * (clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055);
}

function luminance(rgb: Rgb): number {
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

function ratio(a: Rgb, b: Rgb): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Blend front into base by its fraction using encoded values like color-mix in sRGB. */
function mix(front: Rgb, amount: number, base: Rgb): Rgb {
  return [0, 1, 2].map(at => front[at] * amount + base[at] * (1 - amount)) as Rgb;
}

interface Oklch { l: number; c: number; h: number }

function toOklch(rgb: Rgb): Oklch {
  const r = toLinear(rgb[0]), g = toLinear(rgb[1]), b = toLinear(rgb[2]);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return { l: lightness, c: Math.hypot(a, bb), h: Math.atan2(bb, a) };
}

/** Convert OKLCH to linear sRGB without clipping. */
function toLinearRgb(color: Oklch): Rgb {
  const a = color.c * Math.cos(color.h), b = color.c * Math.sin(color.h);
  const l = (color.l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (color.l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (color.l - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function inGamut(linear: Rgb): boolean {
  return linear.every(value => value >= -0.0005 && value <= 1.0005);
}

/** Reduce chroma at lightness l until in sRGB and return hex. */
function fitted(base: Oklch, l: number): string {
  let c = base.c;
  let linear = toLinearRgb({ l, c, h: base.h });
  while (!inGamut(linear) && c > 0) {
    c = Math.max(0, c - C_STEP);
    linear = toLinearRgb({ l, c, h: base.h });
  }
  return toHex(linear.map(fromLinear) as Rgb);
}

/** Minimum theme contrast against base, raised and tinted pill backgrounds. Also test text over color in dark themes. */
function weakest(hex: string, dark: boolean): number {
  const theme = dark ? DARK : LIGHT;
  const color = toRgb(hex);
  const bg = toRgb(theme.bg);
  const tint = mix(color, theme.tint, bg);
  const least = Math.min(ratio(color, bg), ratio(color, toRgb(theme.raised)), ratio(color, tint));
  // Filled light-theme pills skip correction, so omit their text contrast here.
  return dark ? Math.min(least, ratio(toRgb(DARK.ink), color)) : least;
}

function fixFor(hex: string, dark: boolean): string {
  if (weakest(hex, dark) >= MIN_RATIO) return hex;
  const base = toOklch(toRgb(hex));
  let best = hex, bestRatio = weakest(hex, dark);
  const sign = dark ? 1 : -1;
  for (let step = 1; ; step++) {
    const l = base.l + sign * step * L_STEP;
    if (l > 1 + L_STEP || l < -L_STEP) break;
    const candidate = fitted(base, Math.max(0, Math.min(1, l)));
    const score = weakest(candidate, dark);
    if (score >= MIN_RATIO) return candidate;
    if (score > bestRatio) { best = candidate; bestRatio = score; }
  }
  return best;
}

const cache = new Map<string, ConversationColorFixed>();

/** Convert lowercase #rrggbb to cached theme colors. Return gray for invalid input. */
export function fixedConversationColor(hex: string): ConversationColorFixed {
  const hit = cache.get(hex);
  if (hit) return hit;
  if (!CONVERSATION_HEX_PATTERN.test(hex)) return FALLBACK;
  const value = { dark: fixFor(hex, true), light: fixFor(hex, false) };
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(hex, value);
  return value;
}

/** Whether correction changed the color and warrants an editor preview chip. */
export function isConversationColorFixed(hex: string): boolean {
  const value = fixedConversationColor(hex);
  return value.dark !== hex || value.light !== hex;
}
