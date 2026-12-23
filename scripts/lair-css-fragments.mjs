// Preserve original fragments in src/renderer/lair/css. The keyboard focus rule in fragment 15 uses
// `border-radius: inherit` with specificity (0,1,1), overriding 587 single-class radius rules and making focused corners square.
// Remove just that declaration at build time because individual overrides cannot restore each radius.

const FOCUS_RADIUS = /(\[role="button"\]:focus-visible \{\r?\n\s*outline: [^\r\n]*;\r?\n\s*outline-offset: [^\r\n]*;\r?\n)[ \t]*border-radius: inherit;\r?\n/;

export function patchLairFragment(name, text) {
  if (name !== '15-responsive-a11y.css') return text;
  if (!FOCUS_RADIUS.test(text)) {
    throw new Error('운영 Lair 조각 15-responsive-a11y.css 의 키보드 초점 규칙이 바뀌었어. border-radius: inherit 를 빼는 처리를 다시 봐.');
  }
  return text.replace(FOCUS_RADIUS, '$1');
}

// Map 1–12px border radii in merged CSS to --ux-r-* tokens so zero-radius themes such as Dot can remove fixed corners.
// Use matching tokens for 4, 6, 8 and 12px. For other sizes (2, 3, 5, 7, 10px…), min(Npx, token) preserves defaults and allows shrinking.
// Leave larger radii alone. Circles and pills use radius.round (--ux-r-round) when defined and fall back to 50% or 999px.
// Skip values containing parentheses (calc, min, var fallbacks) or '/'. Transform only at build time, preserving fragments and app.css.
const RADIUS_DECL = /(border(?:-(?:top|bottom)-(?:left|right))?-radius\s*:\s*)([^;{}]+)/g;
const EXACT = new Map([[4, 'row'], [6, 'control'], [8, 'float'], [12, 'modal']]);
function radiusToken(px) {
  if (EXACT.has(px)) return `var(--ux-r-${EXACT.get(px)})`;
  const kind = px <= 4 ? 'row' : px <= 6 ? 'control' : px <= 8 ? 'float' : 'modal';
  return `min(${px}px, var(--ux-r-${kind}))`;
}
export function tokenizeRadius(text) {
  return text.replace(RADIUS_DECL, (whole, head, value) => {
    if (value.includes('/') || value.includes('(')) return whole;
    const next = value
      .replace(/(?<![\w.-])(\d+(?:\.\d+)?)px\b/g, (match, num) => {
        const px = Number(num);
        if (px === 999) return `var(--ux-r-round, ${match})`;
        return px > 0 && px <= 12 ? radiusToken(px) : match;
      })
      .replace(/(?<![\w.-])50%/g, 'var(--ux-r-round, 50%)');
    return head + next;
  });
}
