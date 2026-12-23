// Expanded pseudo-locale for development layout checks. Accent and lengthen visible English UI text and wrap it in ⟦ ⟧.
// Leave t(), transmitted text, search indexes and entered values intact. Change only rendered text nodes, title, placeholder and aria-label.
// Enable only in unpackaged desktop windows launched with LAIR_NEXT_PSEUDO_LOCALE=1 (window.lair.pseudoLocale). Exclude web and main-process menus and dialogs.
// Post-render changes may break comparisons with original text when clearing save or error notices or restoring focus after connection failure. Disable for functional tests.
import { uiLanguage } from '../shared/i18n/core.js';

/** Exclude product logos, user text, document previews, code and editors. */
const SKIP = '.logo,.start-logo,.lair-preview-markdown,.lair-preview-text,.lair-preview-doc,.lair-preview-docx,.lair-preview-path,.lair-sheet-cell,.lair-doc-code,script,style,textarea,input,pre,code,[contenteditable=""],[contenteditable="true"],.message-content,.cm-editor,.xterm,[data-no-pseudo]';
const ATTRIBUTES = ['title', 'placeholder', 'aria-label'];
const LETTERS: Readonly<Record<string, string>> = {
  a: 'à', b: 'ƀ', c: 'ç', d: 'ď', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'î', j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ', n: 'ñ', o: 'ö', p: 'þ', q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'û', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ý', z: 'ž',
  A: 'Å', B: 'Ɓ', C: 'Ç', D: 'Ď', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Î', J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'Ṁ', N: 'Ñ', O: 'Ö', P: 'Þ', Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Û', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ý', Z: 'Ž',
};

/** Expand short text (up to 20 characters, including buttons, tabs and labels) by 60% and longer text by 40%, adding at least three characters as on Android. Leave untranslated Korean intact. */
function pseudo(text: string): string | null {
  if (!/[A-Za-z]/.test(text) || text.includes('⟦') || /[가-힣]/.test(text)) return null;
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!match || !match[2]) return null;
  const body = match[2];
  const extra = Math.max(3, Math.ceil(body.length * (body.length <= 20 ? 0.6 : 0.4)));
  return `${match[1]}⟦${body.replace(/[A-Za-z]/g, letter => LETTERS[letter] ?? letter)}${'~'.repeat(extra)}⟧${match[3]}`;
}

const REVERSE: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(LETTERS).map(([plain, accented]) => [accented, plain]));

/** Restore pseudo-localized text for comparisons against original strings. Pass unchanged text through. */
export function plainText(text: string): string {
  if (!text.includes('⟦')) return text;
  return text.replace(/⟦([^⟧]*?)~+⟧/g, (_whole, body: string) => Array.from(body, letter => REVERSE[letter] ?? letter).join(''));
}

function skipped(element: Element | null): boolean {
  if (!element || element.closest(SKIP)) return true;
  // Skip options without value attributes because their text is the value.
  return element instanceof HTMLOptionElement && !element.hasAttribute('value');
}

function textNode(node: Text): void {
  if (skipped(node.parentElement)) return;
  const next = pseudo(node.data);
  if (next !== null) node.data = next;
}

function attributes(element: Element): void {
  // Translate field placeholders and tooltips without touching values. Otherwise skip excluded regions.
  if (element.matches('input,textarea') ? skipped(element.parentElement) : skipped(element)) return;
  for (const name of ATTRIBUTES) {
    const value = element.getAttribute(name);
    const next = value === null ? null : pseudo(value);
    if (next !== null) element.setAttribute(name, next);
  }
}

function walk(root: Node): void {
  if (root instanceof Text) { textNode(root); return; }
  if (!(root instanceof Element)) return;
  attributes(root);
  if (skipped(root)) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text) textNode(node);
    else if (node instanceof Element) attributes(node);
  }
}

export function startPseudoLocale(): void {
  if (window.lair?.pseudoLocale !== true || uiLanguage() !== 'en') return;
  walk(document.body);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData' && record.target instanceof Text) textNode(record.target);
      else if (record.type === 'attributes' && record.target instanceof Element) attributes(record.target);
      else record.addedNodes.forEach(walk);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
}
