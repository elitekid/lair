import type { EngineId } from '../shared/contracts.js';
import {
  ANTIGRAVITY_SVG, CLAUDE_SVG, CODEX_MONO_LIGHT_SVG, CODEX_MONO_SVG, COPILOT_LIGHT_SVG, COPILOT_SVG, CURSOR_LIGHT_SVG, CURSOR_SVG, GEMINI_ICON, GROK_SVG, KIRO_SVG, OPENCODE_DARK_SVG, OPENCODE_LIGHT_SVG, QWEN_SVG,
} from './engine-icons.js';
// Isolate SVGs in data URI images so IDs and styles cannot leak into the document or clash with other icons.
const toUri = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;
interface EngineIcon { light: string; dark: string }
/** light and dark select files by app theme (html[data-theme]). Render once if identical. */
const same = (svg: string): EngineIcon => ({ light: toUri(svg), dark: toUri(svg) });
const ICONS: Record<EngineId, EngineIcon> = {
  codex: { light: toUri(CODEX_MONO_SVG), dark: toUri(CODEX_MONO_LIGHT_SVG) },
  claude: same(CLAUDE_SVG),
  grok: same(GROK_SVG),
  kiro: same(KIRO_SVG),
  opencode: { light: toUri(OPENCODE_LIGHT_SVG), dark: toUri(OPENCODE_DARK_SVG) },
  agy: same(ANTIGRAVITY_SVG),
  qwen: same(QWEN_SVG),
  gemini: { light: GEMINI_ICON, dark: GEMINI_ICON },
  copilot: { light: toUri(COPILOT_SVG), dark: toUri(COPILOT_LIGHT_SVG) },
  cursor: { light: toUri(CURSOR_SVG), dark: toUri(CURSOR_LIGHT_SVG) },
};
const letterMark = (letter: string) => `<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="1.5"/><text x="12" y="16" text-anchor="middle" font-family="sans-serif" font-size="12" fill="currentColor">${letter}</text>`;
/** Fallback letter mark for unknown engine IDs such as those in older records. */
const GEMINI_MARK = letterMark('G');

const iconImg = (uri: string, size: number, themeClass = '') =>
  `<img class="lair-engine-icon${themeClass}" src="${uri}" width="${size}" height="${size}" alt="" aria-hidden="true" draggable="false">`;

/** Engine brand mark for lists and badges. */
export function engineBrand(engine: EngineId, size = 13): string {
  const icon = ICONS[engine as keyof typeof ICONS];
  if (!icon) return `<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" width="${size}" height="${size}" aria-hidden="true" focusable="false">${GEMINI_MARK}</svg>`;
  if (icon.light === icon.dark) return iconImg(icon.light, size);
  return iconImg(icon.light, size, ' is-light-only') + iconImg(icon.dark, size, ' is-dark-only');
}

/** Brand glyph color variable. Codex uses --brand-codex and app.css overrides --engine-codex to match. */
export function engineMarkColor(engine: EngineId): string {
  return engine === 'codex' ? 'var(--brand-codex)' : `var(--engine-${engine})`;
}

/** Engine tabs in the settings model picker use a brand-colored mark and name. Models use text alone. label must already be safe. */
export function engineLabelHtml(engine: EngineId, label: string, size = 13): string {
  return `<span class="sp-engine-mark" style="color: ${engineMarkColor(engine)}" aria-hidden="true">${engineBrand(engine, size)}</span><span class="sp-engine-name">${label}</span>`;
}
