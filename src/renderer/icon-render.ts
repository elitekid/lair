// Render icons and switch weight sets.
// Generated icons.ts embeds regular. The build supplies other weights (thin, light, bold, fill, duotone) as dist/renderer/icon-sets/<name>.js
// loaded once on first use. The IIFE renderer bundle cannot split code and desktop file:// windows cannot fetch files,
// so load same-origin scripts like the diff editor (code-view.js) under CSP script-src 'self'.
// Mark SVGs with data-licon-n="<key>" to swap inner paths in one pass while preserving SVG elements, sizes, classes and events.
// String rendering uses only generated d values. Validate characters in downloaded sets before use.
// Imported icons override weight sets by name. Use only packs (lair-theme://icons/<theme ID>/<hash>.json) validated by readIconPack.
// Render each icon with its own viewBox, presentation attributes (root) and children (els). Callers always control root width, height, class, aria and data-licon-n.
import { ICON_ROOT_ATTRS, readIconPack } from '../logic/icon-pack.js';
import { iconDrawSize } from '../logic/icon-size.js';
import { THEME_ICON_SETS, type ThemeIcon, type ThemeIconEl } from '../shared/theme-catalog.js';
import { extOf, fileIconName, fileTone, setFileIconOverrides } from './file-icon-table.js';
import { PALETTE_SLOTS } from './palette-items.js';
import { ICON_SHAPES } from './icons.js';
import { escapeHtml } from './util.js';

type IconShape = { readonly d: string; readonly o?: number };
type IconShapes = ReadonlyArray<IconShape>;
type IconTable = Readonly<Record<string, IconShapes>>;
type ImportedTable = Readonly<Record<string, ThemeIcon>>;

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Root attributes for weight sets. Generated tables use a filled 256 grid. */
const SET_VIEWBOX = '0 0 256 256';
/** Allow only generated d characters (commands, numbers and separators). Reject quotes and angle brackets. */
const PATH_D = /^[MmLlHhVvCcSsQqTtAaZz0-9.,eE\s+-]+$/;
const REGULAR = 'regular';

/** Current set name and table. Null selects built-in regular. */
let activeName: string = REGULAR;
let activeTable: IconTable | null = null;
/** Load each set once, sharing a promise for concurrent calls by name. Evict failures for retry. */
const loads = new Map<string, Promise<IconTable | null>>();
/** Latest call wins. Earlier requests finishing late stop when this counter changes. */
let latestCall = 0;
/** Increment per set change. Reattached containers (panes) compare render revisions and repaint contents only on mismatch via syncIconsIn. */
let setRevision = 0;
/** Revision marker attribute (dataset name). */
const STAMP = 'iconRev';

/** Imported names mapped to validated icons. Null for absent or empty packs uses only weight sets for rendering and switching. */
let imported: ImportedTable | null = null;
/** Source URL for the current table. Content hashes ensure identical URLs mean identical content. */
let importedUrl: string | null = null;
/** Whether any imported icon has rendered. Until then skip root attribute rewrites to preserve performance in windows without imports. */
let rootsTouched = false;
/** Theme icons.scale. Null enables automatic imported icon sizing (logic/icon-size.ts). */
let importedScale: number | null = null;
/** Latest pack request also wins. */
let latestPackCall = 0;
/** Comparison string for current extension mappings and extension label visibility on large icons (icons.files and icons.fileLabel). */
let fileMapKey = '[]';
let fileLabel = true;
/** In-flight pack requests share a promise per URL. */
let packPending: { url: string; table: Promise<ImportedTable | null> } | null = null;

const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);
// Prefer command-specific icons, then the corresponding header or settings icon with the selected weight.
const baseName = (name: string) => name.startsWith('cmd-') ? own(PALETTE_SLOTS, name) ?? name : name;
function customIcon(table: ImportedTable, name: string) {
  return own(table, name) ?? (name.startsWith('cmd-') ? own(table, baseName(name)) : undefined);
}

/** Shape for a key, falling back to regular if absent from this set. Unknown keys yield undefined. */
function shapesOf(name: string): IconShapes | undefined {
  const key = baseName(name);
  return (activeTable ? own(activeTable, key) : undefined) ?? own(ICON_SHAPES, key);
}

const isSetName = (value: unknown): value is string => typeof value === 'string' && (THEME_ICON_SETS as readonly string[]).includes(value);

const pathMarkup = (shape: IconShape): string => `<path d="${shape.d}"${shape.o === undefined ? '' : ` opacity="${shape.o}"`}/>`;

function pathNode(shape: IconShape): SVGPathElement {
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', shape.d);
  if (shape.o !== undefined) path.setAttribute('opacity', String(shape.o));
  return path;
}

// readIconPack allowlists imported element and attribute names and validates numeric and word values. Escape values anyway.
const attrsMarkup = (attrs: Readonly<Record<string, string>>): string => Object.entries(attrs).map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join('');

function elMarkup(el: ThemeIconEl): string {
  const inner = el.c?.length ? el.c.map(elMarkup).join('') : '';
  return `<${el.t}${attrsMarkup(el.a)}>${inner}</${el.t}>`;
}

/** Imported root attribute string includes its viewBox, currentColor if root lacks fill (SVG defaults to black), and root presentation attributes. */
const importedRootMarkup = (item: ThemeIcon): string =>
  ` viewBox="${escapeHtml(item.vb.join(' '))}"${Object.hasOwn(item.root, 'fill') ? '' : ' fill="currentColor"'}${attrsMarkup(item.root)}`;

function elNode(el: ThemeIconEl): SVGElement {
  const node = document.createElementNS(SVG_NS, el.t);
  for (const [name, value] of Object.entries(el.a)) node.setAttribute(name, value);
  if (el.c?.length) node.append(...el.c.map(elNode));
  return node;
}

export function icon(name: string, size?: number | string, cls?: string): string {
  const custom = imported ? customIcon(imported, name) : undefined;
  const shapes = custom ? undefined : shapesOf(name);
  if (!custom && !shapes) return '';
  const clsAttr = cls ? ` class="${cls}"` : '';
  // name is a generated key (lowercase letters, digits and hyphens) verified as an own property. Imported keys also pass ICON_NAMES validation.
  if (custom) {
    const base = Number(size);
    const draw = base > 0 ? iconDrawSize(custom, base, importedScale, window.devicePixelRatio) : null;
    const shown = draw?.strokeWidth === undefined ? custom : { ...custom, root: { ...custom.root, 'stroke-width': String(draw.strokeWidth) } };
    const sizeText = draw ? ` width="${draw.size}" height="${draw.size}" data-licon-base="${base}"` : size ? ` width="${size}" height="${size}"` : '';
    return `<svg${importedRootMarkup(shown)}${sizeText}${clsAttr} data-licon-n="${name}" aria-hidden="true">${custom.els.map(elMarkup).join('')}</svg>`;
  }
  const sizeAttr = size ? ` width="${size}" height="${size}"` : '';
  return `<svg viewBox="${SET_VIEWBOX}" fill="currentColor"${sizeAttr}${clsAttr} data-licon-n="${name}" aria-hidden="true">${shapes!.map(pathMarkup).join('')}</svg>`;
}

/** Mark file icons with extension and kind for reselection after mapping or theme icon changes. */
const fileMarks = (ext: string, kind: string | undefined): string => ` data-fext="${escapeHtml(ext)}"${kind ? ` data-fkind="${escapeHtml(kind)}"` : ''}`;

/** Inline 14–20px Phosphor icons use only kind color (.fi-<kind> in app.css). Unknown kinds inherit text color. */
export function fileIcon(filename: string, kind?: string, size?: number | string): string {
  const tone = fileTone(filename, kind);
  return icon(fileIconName(filename, kind), size, tone ? `fi-${tone}` : undefined).replace('<svg', `<svg${fileMarks(extOf(filename), kind)}`);
}

const BADGE_LABEL = /^[a-z0-9]{1,5}$/;
/**
 * Large composer tiles, bubble document cards and reply file cards show a folded page with a large extension in the kind color.
 * If the theme imports the file's icon name, render it in the same space instead of the page.
 * width is in pixels and height is 1.3 times width. Use FILE for absent or unsuitable extensions such as those over six characters. Return one SVG string without DOM or measurement.
 */
export function fileBadgeIcon(filename: string, kind: string | undefined, width: number): string {
  const name = String(filename || '');
  const ext = extOf(name);
  const tone = fileTone(name, kind);
  const label = BADGE_LABEL.test(ext) ? ext.toUpperCase() : 'FILE';
  const common = `width="${width}" height="${Math.round(width * 1.3)}" class="fi-badge${tone ? ` fi-${tone}` : ''}" aria-hidden="true" data-file-ext="${label}" data-fbadge="${width}"${fileMarks(ext, kind)}`;
  const custom = imported ? own(imported, fileIconName(name, kind)) : undefined;
  if (custom) return `<svg${importedRootMarkup(custom)} ${common}>${custom.els.map(elMarkup).join('')}</svg>`;
  const fontSize = label.length <= 3 ? 12 : 10;
  const fit = Math.min(label.length * fontSize * 0.68, 30);
  return `<svg viewBox="0 0 40 52" ${common}>`
    + '<path d="M5 1.5H26L38.5 14V47Q38.5 50.5 35 50.5H5Q1.5 50.5 1.5 47V5Q1.5 1.5 5 1.5Z" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>'
    + '<path d="M26 1.5V11Q26 14 29 14H38.5Z" fill="currentColor" fill-opacity="0.35" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>'
    + (fileLabel ? `<text x="20" y="41" text-anchor="middle" font-size="${fontSize}" font-weight="700" fill="currentColor" textLength="${fit}" lengthAdjust="spacingAndGlyphs" font-family="inherit">${label}</text>` : '')
    + '</svg>';
}

/**
 * Sync file icons under root with current mappings and theme icons only on theme changes.
 * Replace large pages entirely. Update only inline names and color classes for the subsequent shape pass. Sync library background kind classes too.
 */
function refileIn(root: ParentNode): void {
  for (const svg of Array.from(root.querySelectorAll<SVGSVGElement>('svg[data-fext]'))) {
    const ext = svg.dataset.fext ?? '';
    const name = ext ? `x.${ext}` : 'x';
    const kind = svg.dataset.fkind;
    const box = svg.closest('.fl-card-thumb, .fl-row-icon');
    if (box) {
      const toneKind = `kind-${fileToneKind(name, kind ?? 'other')}`;
      if (!box.classList.contains(toneKind)) {
        for (const cls of Array.from(box.classList)) if (cls.startsWith('kind-')) box.classList.remove(cls);
        box.classList.add(toneKind);
      }
    }
    const width = Number(svg.dataset.fbadge);
    if (width > 0) {
      const holder = document.createElement('template');
      holder.innerHTML = fileBadgeIcon(name, kind, width);
      svg.replaceWith(holder.content);
      continue;
    }
    const tone = fileTone(name, kind);
    for (const cls of Array.from(svg.classList)) if (cls.startsWith('fi-') && cls !== `fi-${tone}`) svg.classList.remove(cls);
    if (tone) svg.classList.add(`fi-${tone}`);
    svg.setAttribute('data-licon-n', fileIconName(name, kind));
  }
}

/** Update extension mappings and label visibility. Skip unchanged values. */
export function applyFileIcons(map: Readonly<Record<string, string>>, label: boolean): void {
  const key = JSON.stringify(Object.entries(map));
  if (key === fileMapKey && label === fileLabel) return;
  fileMapKey = key;
  fileLabel = label;
  setFileIconOverrides(map);
  setRevision += 1;
  repaint();
}

/** Library card and row background kind comes from extension then backend. Treat extensionless names as uncolored since the backend reads the entire name as an extension. */
export function fileToneKind(filename: string, kind: string): string {
  return fileTone(filename, kind) ?? (!extOf(filename) && fileTone(`x.${kind}`, kind) ? 'other' : kind);
}

/** Replace data-licon placeholders with SVGs as in production Lair hydration. */
export function hydrateIcons(root: ParentNode = document) {
  for (const element of Array.from(root.querySelectorAll<HTMLElement>('[data-licon]'))) {
    const size = element.getAttribute('data-size') || undefined;
    element.outerHTML = icon(element.getAttribute('data-licon') || '', size);
  }
}

/** Copy only known keys, validated d values and opacity from 0 to 1. Drop the entire key for any invalid shape so regular takes over. */
function readSet(raw: unknown): IconTable | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const table: Record<string, IconShapes> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(ICON_SHAPES, key) || !Array.isArray(value) || !value.length) continue;
    const shapes: IconShape[] = [];
    for (const item of value as unknown[]) {
      const d = (item as { d?: unknown } | null)?.d;
      const o = (item as { o?: unknown } | null)?.o;
      if (typeof d !== 'string' || !PATH_D.test(d)) break;
      if (o !== undefined && !(typeof o === 'number' && o >= 0 && o <= 1)) break;
      shapes.push(o === undefined ? { d } : { d, o });
    }
    if (shapes.length === value.length) table[key] = shapes;
  }
  return table;
}

type SetStore = Record<string, unknown>;
const setStore = (): SetStore | undefined => (window as unknown as { LairIconSets?: SetStore }).LairIconSets;

/** Load one non-regular set. Return null on failure. */
function loadSet(name: string): Promise<IconTable | null> {
  const known = loads.get(name);
  if (known) return known;
  const pending = new Promise<IconTable | null>(resolve => {
    const script = document.createElement('script');
    script.src = `./icon-sets/${name}.js`;
    script.onload = () => {
      script.remove();
      const store = setStore();
      const raw = store?.[name];
      // Release the original after copying validated data.
      if (store) delete store[name];
      resolve(readSet(raw));
    };
    script.onerror = () => {
      script.remove();
      resolve(null);
    };
    document.head.append(script);
  });
  loads.set(name, pending);
  void pending.then(table => { if (!table && loads.get(name) === pending) loads.delete(name); });
  return pending;
}

/** Clear previous root presentation attributes (all imported root names and viewBox). Preserve size, classes, aria and events. */
function clearRoot(svg: SVGSVGElement): void {
  for (const name of ICON_ROOT_ATTRS) svg.removeAttribute(name);
  svg.removeAttribute('viewBox');
}

/**
 * Update icons under root in one svg[data-licon-n] pass without layout reads or innerHTML.
 * For imports, clear root attributes, apply the icon's viewBox and root, then replace children. For weight sets, restore default root attributes
 * (256 grid and currentColor fill) only after any imported icon has rendered. Until then swap only inner paths.
 */
function repaintIn(root: ParentNode, importedOnly = false): void {
  const table = imported;
  const resetRoots = rootsTouched;
  const dpr = window.devicePixelRatio;
  if (!importedOnly) refileIn(root);
  for (const svg of Array.from(root.querySelectorAll<SVGSVGElement>('svg[data-licon-n]'))) {
    const key = svg.getAttribute('data-licon-n') ?? '';
    const custom = table ? customIcon(table, key) : undefined;
    if (custom) {
      clearRoot(svg);
      svg.setAttribute('viewBox', custom.vb.join(' '));
      if (!Object.hasOwn(custom.root, 'fill')) svg.setAttribute('fill', 'currentColor');
      for (const [name, value] of Object.entries(custom.root)) svg.setAttribute(name, value);
      // Recompute automatic adjustment and scale from caller size (data-licon-base, initially width) without layout reads.
      const base = Number(svg.dataset.liconBase ?? svg.getAttribute('width'));
      if (base > 0) {
        const draw = iconDrawSize(custom, base, importedScale, dpr);
        svg.dataset.liconBase = String(base);
        svg.setAttribute('width', String(draw.size));
        svg.setAttribute('height', String(draw.size));
        if (draw.strokeWidth !== undefined) svg.setAttribute('stroke-width', String(draw.strokeWidth));
      }
      svg.replaceChildren(...custom.els.map(elNode));
      continue;
    }
    // Scale-only passes update only imported names, leaving default icons untouched.
    if (importedOnly) continue;
    const shapes = shapesOf(key);
    if (!shapes) continue;
    const kept = svg.dataset.liconBase;
    if (kept !== undefined) { svg.setAttribute('width', kept); svg.setAttribute('height', kept); delete svg.dataset.liconBase; }
    if (resetRoots) {
      clearRoot(svg);
      svg.setAttribute('viewBox', SET_VIEWBOX);
      svg.setAttribute('fill', 'currentColor');
    }
    svg.replaceChildren(...shapes.map(pathNode));
  }
}

/** Only on set changes, update attached icons in one pass and stamp attached marked containers with the current revision to avoid rescanning on reattachment. */
function repaint(importedOnly = false): void {
  repaintIn(document, importedOnly);
  const stamp = String(setRevision);
  for (const box of Array.from(document.querySelectorAll<HTMLElement>('[data-icon-rev]'))) box.dataset[STAMP] = stamp;
}

/** Stamp new containers with the current revision since they rendered with the current table. */
export function stampIcons(box: HTMLElement): void {
  box.dataset[STAMP] = String(setRevision);
}

/**
 * Sync icons in reattached containers including cached hidden sets, reopened panes and reused panes.
 * Skip matching revisions at the cost of one string comparison per pane per render. Otherwise scan just that container once.
 */
export function syncIconsIn(box: HTMLElement): void {
  const stamp = String(setRevision);
  if (box.dataset[STAMP] === stamp) return;
  box.dataset[STAMP] = stamp;
  repaintIn(box);
}

/** Currently rendered set name (regular, thin, light, bold, fill or duotone). */
export function currentIconSet(): string {
  return activeName;
}

/**
 * Switch icon sets. Use regular for 'regular', unknown values or load failures. Skip unchanged sets.
 * Latest call wins. The theme broadcast receiver applies the change. The settings picker never calls directly.
 */
export async function applyIconSet(name: unknown): Promise<void> {
  const call = ++latestCall;
  const wanted = isSetName(name) ? name : REGULAR;
  if (wanted === activeName) return;
  const table = wanted === REGULAR ? null : await loadSet(wanted);
  if (call !== latestCall) return;
  const nextName = table ? wanted : REGULAR;
  if (nextName === activeName) return;
  activeName = nextName;
  activeTable = table;
  setRevision += 1;
  repaint();
}

/** Load and validate one pack, sharing pending promises by URL. Return null for load, parse or format errors. */
function loadPack(url: string): Promise<ImportedTable | null> {
  if (packPending?.url === url) return packPending.table;
  const table = fetch(url)
    .then(response => (response.ok ? response.json() as Promise<unknown> : null))
    .then(raw => (raw === null ? null : readIconPack(raw)?.pack.icons ?? null))
    .catch(() => null);
  const pending = { url, table };
  packPending = pending;
  void table.then(() => { if (packPending === pending) packPending = null; });
  return table;
}

/**
 * Switch imported packs. Clear the table on null or load or validation failure so those names use the weight set.
 * Skip refetching identical content-hashed URLs. Latest call wins. On table changes bump the revision and update in one pass like applyIconSet.
 * Return false only if the latest call failed loading or validation. Callers must leave the URL unrecorded to retry on next application.
 */
export async function applyIconPack(url: string | null): Promise<boolean> {
  const call = ++latestPackCall;
  if (url === importedUrl) return true;
  const loaded = url === null ? null : await loadPack(url);
  if (call !== latestPackCall) return true;
  const next = loaded && Object.keys(loaded).length ? loaded : null;
  // Leave failed URLs unrecorded for retry on the next matching call.
  importedUrl = loaded ? url : null;
  const ok = url === null || loaded !== null;
  if (next === null && imported === null) return ok;
  imported = next;
  if (next) rootsTouched = true;
  setRevision += 1;
  repaint();
  return ok;
}

/** Change imported icon scale (null for automatic sizing). Skip unchanged values, otherwise resize in one pass. */
export function applyIconScale(value: number | null): void {
  const next = typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  if (next === importedScale) return;
  importedScale = next;
  if (!imported) return;
  setRevision += 1;
  repaint(true);
}

/**
 * Preview SVGs use the chosen set's table. Omit data-licon-n to exclude previews from set updates.
 * Use regular for missing keys or unavailable sets. Share the applyIconSet cache.
 * Skip imported overrides to show the actual weight.
 */
export async function iconSetPreview(name: string, keys: readonly string[], size: number): Promise<SVGSVGElement[]> {
  const table = isSetName(name) && name !== REGULAR ? await loadSet(name) : null;
  const out: SVGSVGElement[] = [];
  for (const name of keys) {
    const key = baseName(name);
    const shapes = (table ? own(table, key) : undefined) ?? own(ICON_SHAPES, key);
    if (!shapes) continue;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', SET_VIEWBOX);
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    svg.append(...shapes.map(pathNode));
    out.push(svg);
  }
  return out;
}
