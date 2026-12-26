/**
 * Theme tokens, limits, persisted files, requests and results.
 * Data and types only. src/logic/theme-values.ts validates, normalizes and computes contrast.
 * CSS defines defaults restored by clearing overrides. Descriptions use theme.token.<key> localization keys.
 * Replace {scheme} in per-scheme color vars with light or dark.
 */

import { CONVERSATION_COLORS, CONVERSATION_LEGACY_COLORS } from './conversation-color';

/** filemap stores comma-separated "extension=iconName" pairs. */
export type ThemeTokenKind = 'color' | 'length' | 'number' | 'font' | 'enum' | 'filemap';
export interface ThemeTokenRow {
  key: string;
  vars: readonly string[];
  kind: ThemeTokenKind;
  /** per separates light and dark colors. both shares a value across schemes. */
  scheme: 'both' | 'per';
  min?: number;
  max?: number;
  step?: number;
  options?: readonly string[];
  /** Minimum alpha is 0.7 for text and 0.4 for backgrounds behind text. */
  minAlpha?: number;
}

const color = (key: string, vars: string[], scheme: 'both' | 'per' = 'per', minAlpha?: number): ThemeTokenRow =>
  ({ key, vars, kind: 'color', scheme, minAlpha });
const length = (key: string, vars: string[], min: number, max: number): ThemeTokenRow => ({ key, vars, kind: 'length', scheme: 'both', min, max, step: 1 });
const number = (key: string, vars: string[], min: number, max: number, step: number): ThemeTokenRow => ({ key, vars, kind: 'number', scheme: 'both', min, max, step });
const font = (key: string, vars: string[]): ThemeTokenRow => ({ key, vars, kind: 'font', scheme: 'both' });

const AREA_BORDER = ['sidebar', 'header', 'status', 'input', 'panel', 'peek'] as const;
const CODE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['kw', 'kw'], ['str', 'str'], ['com', 'com'], ['num', 'num'], ['fn', 'fn'], ['type', 'type'], ['tag', 'tag'], ['bad', 'bad'],
  ['add', 'add'], ['addText', 'add-text'], ['del', 'del'], ['delText', 'del-text'], ['selection', 'selection'], ['activeLine', 'active-line'],
  ['match', 'match'], ['matchSelected', 'match-selected'],
];

/** Legacy values accepted during theme import and validation only. */
const THEME_ICON_SETS = ['regular', 'thin', 'light', 'bold', 'fill', 'duotone'] as const;
/** File kinds with --kind-<kind> colors for row icons, large thumbnails and the library. */
export const THEME_FILE_KINDS = ['pdf', 'doc', 'sheet', 'slide', 'code', 'video', 'audio', 'archive'] as const;
/** Extension text on large thumbnails defaults to on. */
export const THEME_FILE_LABELS = ['on', 'off'] as const;
/** Limits on extension-to-icon pair count and extension length. */
export const THEME_FILE_MAP_LIMITS = { pairs: 60, extMax: 12 } as const;

/**
 * Theme scenes run an HTML entry file and bundled assets in an isolated iframe. Only types and limits live here.
 * src/logic/theme-scene.ts validates, src/host/theme-assets.ts stages, src/desktop/theme/scene-protocol.ts serves and src/renderer/theme-motion.ts plays scenes.
 */
export const THEME_SCENE_LAYERS = ['back', 'front'] as const;
export type ThemeSceneLayer = typeof THEME_SCENE_LAYERS[number];
export const THEME_SCENE_LIMITS = {
  /** File count including the entry file. */
  files: 32,
  fileBytes: 32 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
  /** Relative path length and depth in components including the filename. */
  pathMax: 120,
  depth: 4,
  /** Staged bundle header size in bytes (JSON file list). */
  headBytes: 16 * 1024,
} as const;
/** Window video extensions and Content-Type values drive stored name and package path checks, host assets and scene types below. */
export const THEME_VIDEO_TYPES = { mp4: 'video/mp4', webm: 'video/webm' } as const;
export type ThemeVideoExtension = keyof typeof THEME_VIDEO_TYPES;
/** Supported scene extensions and serving Content-Type values. */
export const THEME_SCENE_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', txt: 'text/plain; charset=utf-8', glsl: 'text/plain; charset=utf-8', frag: 'text/plain; charset=utf-8', vert: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  ...THEME_VIDEO_TYPES, mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav',
  woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm',
};
/** path is scene-relative. file is the stored name under scene/ in the theme folder (<16-character hash>.<extension>). */
export interface ThemeSceneFile { path: string; file: string; bytes: number }
export interface ThemeScene { entry: string; layer: ThemeSceneLayer; files: ThemeSceneFile[] }
/** Device playback preferences outside the theme and current status. unsupported covers web and remote windows, disabled means launched with --disable-theme-effects. */
export const THEME_MOTION_MODES = ['auto', 'on', 'off'] as const;
export type ThemeMotionMode = typeof THEME_MOTION_MODES[number];
export interface ThemeMotionSettings { mode: ThemeMotionMode; pauseOnBattery: boolean }
export type ThemeMotionState = 'none' | 'loading' | 'running' | 'failed' | 'paused-hidden' | 'paused-reduced' | 'paused-battery' | 'off' | 'unsupported' | 'disabled';

export const THEME_TOKENS: readonly ThemeTokenRow[] = [
  color('palette.rowBg', ['--palette-row-bg']),
  color('palette.text', ['--palette-text'], 'per', 0.7),
  color('palette.icon', ['--palette-icon']),
  color('palette.selection', ['--palette-selection']),
  color('palette.selectedText', ['--palette-selected-text'], 'per', 0.7),
  color('palette.selectedIcon', ['--palette-selected-icon']),
  color('palette.heading', ['--palette-heading'], 'per', 0.7),
  color('palette.count', ['--palette-count'], 'per', 0.7),
  color('palette.check', ['--palette-check']),
  color('palette.keyText', ['--palette-key-text'], 'per', 0.7),
  color('palette.keyBg', ['--palette-key-bg']),
  length('palette.rowHeight', ['--palette-row-height'], 22, 56),
  length('palette.rowRadius', ['--palette-row-radius'], 0, 16),
  length('palette.rowGap', ['--palette-row-gap'], 2, 24),
  length('palette.rowPadding', ['--palette-row-padding'], 2, 30),
  length('palette.textSize', ['--palette-text-size'], 10, 24),
  length('palette.iconSize', ['--palette-icon-size'], 12, 28),
  length('palette.headingSize', ['--palette-heading-size'], 9, 20),
  length('palette.keySize', ['--palette-key-size'], 9, 20),
  length('palette.keyRadius', ['--palette-key-radius'], 0, 8),
  length('palette.keyPadding', ['--palette-key-padding'], 0, 12),
  color('surface.frame', ['--ui-frame']),
  color('surface.paper', ['--ui-paper'], 'per', 0.4),
  color('surface.pop', ['--ui-pop']),
  color('surface.hover', ['--bg-hover']),
  color('surface.sunken', ['--bg-sunken']),
  color('bubble.user', ['--user-bubble']),
  color('area.sidebar.bg', ['--area-sidebar-bg'], 'per', 0.4),
  color('area.header.bg', ['--area-header-bg']),
  color('area.status.bg', ['--area-status-bg']),
  color('area.chat.bg', ['--area-chat-bg'], 'per', 0.4),
  color('area.peek.bg', ['--area-peek-bg'], 'per', 0.4),
  color('area.peekHead.bg', ['--area-peekhead-bg']),
  color('area.input.bg', ['--area-input-bg'], 'per', 0.4),
  color('area.panel.bg', ['--area-panel-bg'], 'per', 0.4),
  ...AREA_BORDER.map(area => color(`area.${area}.border`, [`--area-${area}-border`])),
  color('area.panelHead.bg', ['--area-panelhead-bg']),
  color('area.panelHead.border', ['--area-panelhead-border']),
  color('text.primary', ['--text-primary'], 'per', 0.7),
  color('text.secondary', ['--text-secondary'], 'per', 0.7),
  color('text.tertiary', ['--text-tertiary'], 'per', 0.7),
  color('text.onAccent', ['--text-on-accent'], 'per', 0.7),
  color('title.sidebar', ['--title-sidebar-fg'], 'per', 0.7),
  color('title.pane', ['--title-pane-fg'], 'per', 0.7),
  color('title.terminalPane', ['--title-term-pane-fg'], 'per', 0.7),
  color('text.onSolid', ['--on-solid-fg'], 'per', 0.7),
  color('accent.action', ['--action']),
  color('accent.pick', ['--pick-accent']),
  color('selection.bg', ['--selection-bg']),
  color('accent.brand', ['--brand']),
  color('link', ['--link']),
  color('focus.ring', ['--ux-focus-ring']),
  color('status.danger', ['--danger']),
  color('status.success', ['--success']),
  color('status.warn', ['--warn']),
  color('status.info', ['--info']),
  color('border.normal', ['--border']),
  color('border.strong', ['--border-strong']),
  color('shadow.color', ['--shadow-user-color']), // styles/theme-areas.css multiplies this color by shadow.strength once for three shadow levels.
  number('motion.speed', ['--ui-motion-speed'], 0, 2, 0.1),
  number('shadow.strength', ['--shadow-k'], 0, 2, 0.05),
  number('shadow.softness', ['--shadow-k-blur'], 0, 2, 0.05),
  length('shadow.hard', ['--shadow-hard'], 0, 12), // When set, use sharp shadows without blur (styles/theme-controls.css).
  color('control.bg', ['--ctl-bg']),
  color('control.border', ['--ctl-border']),
  color('control.hover', ['--ctl-hover']),
  color('control.press', ['--ctl-press']),
  color('control.lift', ['--ctl-lift']),
  length('control.borderWidth', ['--ctl-bw'], 0, 6),
  color('input.border', ['--input-border']),
  color('input.bg', ['--input-bg'], 'per', 1),
  color('switch.on', ['--switch-on']),
  color('overlay.bg', ['--overlay-bg'], 'per', 0.7),
  color('overlay.fg', ['--overlay-fg'], 'per', 0.7),
  color('media.button', ['--media-button-bg']),
  ...['video', 'audio', 'doc', 'code', 'broken'].map(kind => color(`fileKind.${kind}`, [`--kind-${kind}-bg`])),
  /** fileKind.<kind> sets library card backgrounds and fileKind.<kind>.color sets icon and thumbnail colors. */
  ...THEME_FILE_KINDS.map(kind => color(`fileKind.${kind}.color`, [`--kind-${kind}`], 'per', 0.7)),
  // Conversation tags (app.css --conv-*). The 16 new colors also override matching --conv-face-* fills. Preserve user-picked colors.
  ...CONVERSATION_COLORS.map(name => color(`tag.${name}`, [`--conv-${name}`, `--conv-face-${name}`], 'per', 0.7)),
  ...CONVERSATION_LEGACY_COLORS.map(name => color(`tag.${name}`, [`--conv-${name}`], 'per', 0.7)),
  length('tag.radius', ['--tag-r'], 0, 12),
  color('tag.border', ['--tag-border']),
  color('tag.text', ['--tag-fg'], 'per', 0.7),
  color('tab.border', ['--tab-border']),
  color('tab.activeBg', ['--tab-active-bg']),
  length('radius.row', ['--ux-r-row'], 0, 8),
  length('radius.control', ['--ux-r-control'], 0, 12),
  length('radius.float', ['--ux-r-float'], 0, 16),
  length('radius.modal', ['--ux-r-modal'], 0, 20),
  length('radius.chip', ['--ux-r-chip'], 0, 8),
  length('radius.round', ['--ux-r-round'], 0, 12), // Circles (50%) and pills (999px) retain their round shape when unset.
  font('font.ui', ['--font-sans']),
  font('font.body', ['--font-body']),
  font('font.mono', ['--font-mono']),
  font('font.terminal', []),
  number('text.scale', ['--text-ui-k'], 0.85, 1.25, 0.05),
  number('text.bodyScale', ['--text-body-k'], 0.85, 1.4, 0.05),
  number('text.monoScale', ['--text-mono-k'], 0.85, 1.25, 0.05),
  ...Array.from({ length: 16 }, (_, index) => color(`terminal.ansi${index}`, [`--term-{scheme}-ansi-${index}`])),
  color('terminal.selection', ['--term-{scheme}-selection']),
  color('terminal.background', ['--term-{scheme}-bg'], 'per', 1),
  color('terminal.foreground', ['--term-{scheme}-fg'], 'per', 0.7),
  color('terminal.cursor', ['--term-{scheme}-cursor']),
  ...CODE_KEYS.map(([key, css]) => color(`code.${key}`, [`--code-${css}`])),
  /** Keep existing theme files readable. New edits cannot select a weight. */
  { key: 'icons.set', vars: [], kind: 'enum', scheme: 'both', options: THEME_ICON_SETS },
  /** ThemeApplyList.iconScale multiplies imported icon size. When absent, adjust automatically for integer cells and stroke width. */
  number('icons.scale', [], 0.75, 1.75, 0.05),
  /** ThemeApplyList.fileLabel controls extension text on large thumbnails. */
  { key: 'icons.fileLabel', vars: [], kind: 'enum', scheme: 'both', options: THEME_FILE_LABELS },
  /** ThemeApplyList.fileIcons overrides extension mappings (e.g. "hwp=file-doc, hwpx=file-doc"). */
  { key: 'icons.files', vars: [], kind: 'filemap', scheme: 'both' },
];

/** Unimplemented tokens omitted from listing and storage. Currently empty. */
export const THEME_TOKENS_LATER: readonly ThemeTokenRow[] = [];

/** Background locations include window and theme areas plus set and session targets. */
export const THEME_BG_AREAS = ['window', 'sidebar', 'chat', 'panel'] as const;
export type ThemeBgArea = typeof THEME_BG_AREAS[number];
export const THEME_TARGET_KINDS = ['set', 'session'] as const;
/** Maximum remaining time (ms) for web and remote theme writes. Hosts clamp it and remote windows supply it when deadlines are absent. */
export const THEME_HOST_REQUEST_MAX_MS = 120_000;
export type ThemeTargetKind = typeof THEME_TARGET_KINDS[number];
export const THEME_BG_FITS = ['cover', 'contain', 'tile', 'center'] as const;
export const THEME_BG_POSITIONS = ['center', 'top', 'bottom', 'left', 'right'] as const;
export interface ThemeBackground {
  image: string | null;
  opacity: number;
  fit: typeof THEME_BG_FITS[number];
  position: typeof THEME_BG_POSITIONS[number];
  blur: number;
  /** Imported pixel channel extrema (0–255). Assume full range for legacy or transparent images without data. Target backgrounds use the blurred image copy. */
  range?: readonly [number, number];
  /**
   * Only set and session targets carry this field. Omit for window and area backgrounds.
   * Bake target blur on save. With blur>0, image is blurred and source names the unblurred resized original in the same images folder for future adjustments.
   * Render bg.image directly without a second CSS filter. Omit source at blur 0.
   */
  source?: string;
  /**
   * Window-only video. image stores the first frame as a poster for paused, web and remote views using the normal image path.
   * Omit range for video backgrounds.
   */
  video?: ThemeWindowVideo;
}
/** file is theme-relative videos/<16-character content hash>.mp4 or .webm. name is the original basename. */
export interface ThemeWindowVideo { file: string; name: string; bytes: number }
export const THEME_BG_DEFAULT: ThemeBackground = { image: null, opacity: 0.12, fit: 'cover', position: 'center', blur: 0 };
export const THEME_BG_OPACITY = { min: 0.05, windowMax: 1, otherMax: 0.6, step: 0.01 } as const;
export const THEME_BG_BLUR = { min: 0, max: 24 } as const;

/** Block writes for file format versions newer than the app supports. */
export const THEME_FORMAT_VERSION = 1;
export const THEME_FILE_FORMAT = 'lair-theme';
export const THEME_TARGETS_FORMAT = 'lair-theme-targets';

const MiB = 1024 * 1024;
export const THEME_LIMITS = {
  maxThemes: 20,
  nameMax: 40,
  historyKeep: 10,
  patchKeys: 80,
  imageSourceBytes: 20 * MiB,
  /** Shared maximum bytes per asset chunk sent from host to connection window. */
  assetChunkBytes: MiB,
  imageSide: 16384,
  imagePixels: 40_000_000,
  imageOutBytes: 4 * MiB,
  imageLongSideTheme: 3840,
  imageLongSideTarget: 1600,
  jpegQuality: 88,
  themeImagesBytes: 100 * MiB,
  targetImagesBytes: 200 * MiB,
  targetItems: 200,
  themesTotalBytes: 1024 * MiB,
  trashDays: 7,
  fontLocalNameMax: 64,
  fontListMax: 4,
  /** Imported icon limits for one upload, SVG source and element count per icon, saved bundle and notices. */
  iconFileBytes: 2 * MiB,
  iconSourceBytes: 16 * 1024,
  iconElements: 64,
  iconPackBytes: 2 * MiB,
  iconNoticeBytes: 64 * 1024,
  iconSourceMax: 300,
  /** Font limits per file and per theme. Overall caps above also apply (100MiB per theme and 1GiB across themes). */
  fontFileBytes: 32 * MiB,
  themeFontsBytes: 64 * MiB,
  fontSourceMax: 512,
  /** Window video file size and original filename length. Overall caps above also apply (100MiB per theme and 1GiB across themes). */
  videoFileBytes: 64 * MiB,
  videoNameMax: 255,
} as const;

/** Font extensions drive host asset types, stored filename checks and byte format detection. */
export const THEME_FONT_EXTENSIONS = ['ttf', 'otf', 'woff2'] as const;
/** Stored background extensions for validating saved names and package paths. */
export const THEME_IMAGE_EXTENSIONS = ['jpg', 'png'] as const;

/** Font licenses. user indicates user responsibility. Others require a source URL and license text. */
export const THEME_FONT_LICENSES = ['OFL-1.1', 'Apache-2.0', 'user'] as const;
export type ThemeFontLicense = typeof THEME_FONT_LICENSES[number];

/** Icon licenses. user covers supplied SVGs and own covers AI-drawn icons. Excludes attribution requirements such as CC-BY. */
export const THEME_ICON_LICENSES = ['MIT', 'ISC', 'Apache-2.0', 'OFL-1.1', 'CC0-1.0', 'user', 'own'] as const;
export type ThemeIconLicense = typeof THEME_ICON_LICENSES[number];
/** Allowed rewritten icon elements and attributes validated by src/logic/icon-pack.ts. */
export const THEME_ICON_ELEMENTS = ['g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon'] as const;
export const THEME_ICON_ATTRS = {
  /** One finite number. */
  number: ['cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2', 'stroke-width', 'opacity', 'stroke-miterlimit', 'fill-opacity', 'stroke-opacity', 'stroke-dashoffset'],
  /** One predefined keyword. */
  word: { fill: ['none', 'currentColor'], stroke: ['none', 'currentColor'], 'stroke-linecap': ['butt', 'round', 'square'], 'stroke-linejoin': ['miter', 'round', 'bevel'], 'fill-rule': ['nonzero', 'evenodd'], 'clip-rule': ['nonzero', 'evenodd'], 'shape-rendering': ['auto', 'optimizeSpeed', 'crispEdges', 'geometricPrecision'], 'vector-effect': ['none', 'non-scaling-stroke'] },
  /** Shape strings. d contains path commands, points a number list and transform numeric matrix, translate, scale or rotate operations. */
  shape: ['d', 'points', 'transform'],
} as const;
/** Accept then strip these root svg attributes because callers control size and styling. Require xmlns to match the SVG namespace. */
export const THEME_ICON_ROOT_DROPPED = ['width', 'height', 'class', 'aria-hidden', 'role', 'focusable', 'version', 'xmlns'] as const;
export const THEME_ICON_PACK_FORMAT = 'lair-icons';

/** Rewritten element with THEME_ICON_ELEMENTS tag t, validated attributes a and group children c. */
export interface ThemeIconEl { t: string; a: Record<string, string>; c?: ThemeIconEl[] }
/** Rewritten icon. vb is a positive-size viewBox, root holds svg presentation attributes (fill, stroke, stroke-*), src indexes bundle sources. */
export interface ThemeIcon { vb: [number, number, number, number]; root: Record<string, string>; els: ThemeIconEl[]; src: number }
/** Source notice filename under icons-notices/ in the theme folder (<16-character hash>.txt). */
export interface ThemeIconSource { license: ThemeIconLicense; source?: string; notice?: string }
/** Contents of icons/<16-character hash>.json. Content-based names let history and undo change only icons.file in theme.json. */
export interface ThemeIconPack { format: typeof THEME_ICON_PACK_FORMAT; formatVersion: number; sources: ThemeIconSource[]; icons: Record<string, ThemeIcon> }
/** Imported icon metadata in theme.json includes sources for displaying counts and origins and cleaning unused files without reading the bundle. */
export interface ThemeIconsRef { file: string; count: number; sources: ThemeIconSource[] }

/** Colors use lowercase #rrggbbaa, lengths and numbers use numbers, keywords use strings and fonts use lists. */
export type ThemeFontEntry = { local: string } | { file: string };
export type ThemeValue = string | number | ThemeFontEntry[];
export type ThemeValueMap = Record<string, ThemeValue>;

/**
 * notice stores this revision's registered license text hash (first 16 SHA-256 characters as in notice filenames), or null for no registration.
 * One notice per font hash may survive from another revision. Only this field establishes registration. Legacy rows without it still check disk.
 */
export interface ThemeFontFile { file: string; family: string; weight: number; style: string; license: string; source: string; notice?: string | null }
export interface ThemeFile {
  format: typeof THEME_FILE_FORMAT;
  formatVersion: number;
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  values: ThemeValueMap;
  light: ThemeValueMap;
  dark: ThemeValueMap;
  backgrounds: Partial<Record<ThemeBgArea, ThemeBackground>>;
  fonts: Record<string, ThemeFontFile>;
  /** Imported icons. Fall back to the weight set alone when absent. */
  icons?: ThemeIconsRef;
  /** Scene files reside under scene/ in the theme folder. */
  scene?: ThemeScene;
}
export interface ThemeState { formatVersion: number; active: string | null; order: string[] }
export interface ThemeTargetItem { host: string; kind: ThemeTargetKind; id: string; bg: ThemeBackground; seenAt: string }
export interface ThemeTargetsFile { format: typeof THEME_TARGETS_FORMAT; formatVersion: number; revision: number; items: ThemeTargetItem[] }

export type ThemeRejectCode = 'unknown-key' | 'bad-format' | 'out-of-range' | 'contrast-low' | 'font-missing' | 'unknown-icon' | 'not-imported' | 'bad-svg' | 'too-large' | 'bad-font' | 'bad-license' | 'font-unchecked';
export type ThemeStoreStatus = 'ok' | 'format-newer' | 'load-failed';
/** remote marks host themes listed in a connection window. */
export interface ThemeListEntry { id: string; name: string; revision: number; bytes: number; remote?: true }
/** Read result and lair:theme-custom broadcast format. The renderer discards broadcasts at or below the received revision. */
export interface ThemeSnapshot {
  status: ThemeStoreStatus;
  warnings: string[];
  active: string | null;
  themes: ThemeListEntry[];
  current: ThemeFile | null;
  historyCount: number;
  targets: ThemeTargetsFile;
  targetsHistoryCount: number;
  targetsBytes: number;
  /** Per-process computer marker to verify screen reads and edits target the same computer (target-changed). */
  deviceId: string;
  /** Connection window host name and theme list receipt status. Absent locally or when the host lacks remote theme support. */
  remoteHost?: { name: string; reachable: boolean };
  /** App launched with --disable-theme-effects, suppressing scenes. */
  effectsDisabled?: true;
}

/** Font upload. The main process resolves temporary host asset IDs to bytes. notice holds license bytes. */
export interface ThemeFontAsset { bytes: Uint8Array; notice?: Uint8Array }
export type ThemeBgPatch = { image?: Uint8Array | null; /** Temporary host asset ID resolved by the main process to bytes in place of image. */ assetId?: string; remove?: boolean; opacity?: number; fit?: string; position?: string; blur?: number };
/**
 * Optional fields on every write.
 * deadline (epoch ms) limits AI screen command waits. At queue entry and just before commit, the main process returns timed-out without saving if expired.
 * sessionId identifies the app.theme-asset-stage caller. Reject mismatched staging sessions as asset-expired.
 */
export interface ThemeRequestMeta { deadline?: number; sessionId?: string }
/**
 * Per-browser web workspace theme (null disables styling) carried by remote:theme-read and remote:theme-request.
 * Missing or unknown IDs follow the host's active theme. Requests with this field preserve the host's active selection.
 */
export interface ThemeViewer { active: string | null }
/** Write request with embedded image bytes. The caller resolves temporary assets first. */
export type ThemeRequest = ThemeRequestBody & ThemeRequestMeta;
type ThemeRequestBody =
  | { op: 'set'; values: Record<string, unknown>; scheme?: 'light' | 'dark' | 'both'; themeId?: string; fontAssets?: Record<string, ThemeFontAsset>; /** Previously rejected keys. For UI installation failures (font-missing or font-unchecked), preserve values for asset IDs. The main process skips saving those keys and strips this list while retaining used IDs. Only asset resolution failures (font-missing or bad-license) enter the returned rejection list. */ preRejected?: Array<{ key: string; code: 'font-missing' | 'font-unchecked' | 'bad-license' }> }
  /** Missing media selects an image request. 'video' selects ThemeVideoRequest. */
  | ({ op: 'background'; scope: ThemeBgArea; media?: undefined } & ThemeBgPatch)
  | ThemeVideoRequest
  | ({ op: 'target-background'; host: string; kind: ThemeTargetKind; id: string } & ThemeBgPatch)
  | { op: 'target-forget'; host: string; kind: ThemeTargetKind; id: string }
  | { op: 'undo'; of?: 'theme' | 'targets' }
  | { op: 'reset'; scope: 'all' | 'keys'; keys?: string[]; areas?: string[] }
  | { op: 'create'; name?: string; from?: 'default' | 'current' | string }
  | { op: 'switch'; themeId: string | null }
  | { op: 'rename'; themeId: string; name: string }
  | { op: 'delete'; themeId: string }
  | ThemeIconsRequest
  | ThemeSceneRequest;
/**
 * Window video request. Set a staged .mp4 or .webm assetId from app.theme-asset-stage with optional opacity, remove it or change opacity alone.
 * remove clears only video and returns no-video for images. Manual file selection uses UiThemeBridge.custom.pickThemeVideo.
 */
export interface ThemeVideoRequest extends ThemeRequestMeta { op: 'background'; scope: 'window'; media: 'video'; assetId?: string; remove?: boolean; opacity?: number; image?: never; fit?: never; position?: never; blur?: never }
/** Add a scene, change its layer or remove it. data holds staged package bytes. If assetId is supplied, the main process resolves it into bytes in data. Adding a scene creates a theme if absent. */
export interface ThemeSceneRequest { op: 'scene'; themeId?: string; assetId?: string; data?: Uint8Array; layer?: string; remove?: boolean }
/**
 * Import or remove icons. data contains bytes of one SVG (name required) or JSON mapping names to SVG text. The main process resolves assetId into data.
 * notice and noticeAssetId supply original notices. JSON replaces all imported icons unless merging. Single SVGs always append. remove accepts names or 'all'.
 * Import creates a new theme when styling is disabled.
 */
export interface ThemeIconsRequest {
  op: 'icons'; themeId?: string;
  data?: Uint8Array; assetId?: string; name?: string; license?: string; source?: string; merge?: boolean;
  notice?: Uint8Array; noticeAssetId?: string;
  remove?: string[] | 'all';
}

export type ThemeErrorCode =
  | 'bad-request' | 'format-newer' | 'load-failed' | 'unknown-theme' | 'unknown-target' | 'name-taken' | 'bad-name' | 'too-many'
  | 'not-image' | 'too-large' | 'too-many-targets' | 'nothing-to-undo' | 'bad-value' | 'asset-expired' | 'internal'
  | 'bad-svg' | 'bad-license' | 'bad-font' | 'unknown-icon' | 'not-imported' | 'host-unreachable'
  | 'timed-out'
  /**
   * Window video errors. not-video means unsupported format (requires MP4 H.264 or WebM) or unreadable first frame. video-too-large exceeds videoFileBytes.
   * no-video indicates no window video, theme-changed a switch during selection, cancelled a dismissed picker and unavailable a web or remote view.
   */
  | 'not-video' | 'video-too-large' | 'no-video' | 'theme-changed' | 'cancelled' | 'unavailable';
/** Shared type and runtime table for temporary host assets including images, icon text and notices, fonts, scene bundles and background video. */
export const THEME_ASSET_KINDS = ['image', 'icons', 'notice', 'font', 'scene', 'video'] as const;
export type ThemeAssetKind = typeof THEME_ASSET_KINDS[number];
/** Exceeded storage limit for one font, all theme fonts, one entire theme or all themes. */
export type ThemeLimitKind = 'font-file' | 'fonts' | 'theme' | 'themes';
export interface ThemeResult {
  ok: boolean;
  code?: ThemeErrorCode;
  revision?: number;
  applied?: string[];
  rejected?: Array<{ key: string; code: ThemeRejectCode; limit?: ThemeLimitKind; note?: string }>;
  created?: { id: string; name: string };
  image?: { id: string; bytes: number; width: number; height: number };
  /** Successfully assigned window video with its first frame in image. */
  video?: ThemeWindowVideo;
  restoredFromRevision?: number;
  historyDropped?: number;
  targetsDropped?: number;
  themeId?: string | null;
  /** Result of 'icons' includes updated imported count and names missing from the supplied bundle that retain weight set rendering. */
  icons?: { count: number; missing: string[] };
  /** For too-large, the UI selects guidance by limit type and gets thresholds from THEME_LIMITS. */
  limit?: ThemeLimitKind;
  snapshot?: ThemeSnapshot;
}

/** Complete per-scheme values merged with common settings. src/logic/theme-apply.ts builds both window arguments and lair:theme-custom broadcasts. */
export interface ThemeApplyList {
  revision: number;
  themeId: string | null;
  light: Record<string, string>;
  dark: Record<string, string>;
  /** sidebarImage and panelImage signal area images with opaque backing to mask the window image. Older lists may omit them. */
  attrs: { layers: boolean; windowImage: boolean; title: boolean; text: boolean; setImage: boolean; sidebarImage?: boolean; panelImage?: boolean };
  /** Quoted CSS font list for font.terminal or null for terminal style defaults. */
  terminalFont: string | null;
  /** Compatibility field for theme consumers. */
  iconSet: 'regular';
  /** Imported icon bundle URL (lair-theme://icons/<theme id>/<hash>.json) and count, or null. Older lists may omit this. */
  iconPack?: { url: string; count: number } | null;
  /** icons.scale or null for automatic imported icon adjustment. Older lists may omit this. */
  iconScale?: number | null;
  /** Parsed icons.files extension-to-icon map, empty if unset. Older lists may omit this. */
  fileIcons?: Record<string, string>;
  /** Extension text on large thumbnails. Defaults to visible when omitted by older lists. */
  fileLabel?: boolean;
  /** Short fingerprint for terminal and code color changes. The renderer uses it to decide whether to increment data-theme-rev. */
  colorKey: string;
}

export const THEME_PACKAGE = {
  format: 'lair-theme-package', version: 1, manifest: 'lairtheme.json',
  inputBytes: 160 * MiB, unpackedBytes: 200 * MiB, manifestBytes: MiB, chunkBytes: MiB,
  signatureEntries: 8, stagingMs: 30 * 60 * 1000,
} as const;

export type ThemePackageError = 'bad-zip' | 'bad-path' | 'bad-manifest' | 'bad-integrity' | 'bad-name'
  | 'format-newer' | 'format-old' | 'too-large' | 'too-many' | 'unknown-theme' | 'load-failed' | 'internal' | 'unavailable' | 'cancelled';
export type ThemePackageFailure = { ok: false; code: ThemePackageError; limit?: ThemeLimitKind };
export type ThemePackageExportResult = { ok: true } | ThemePackageFailure;
export type ThemePackageImportResult = { ok: true; imported: { id: string; name: string } } | ThemePackageFailure;
export interface ThemePackageLicense {
  kind: 'font' | 'icons';
  name: string;
  license: string;
  source: string;
  notice: string | null;
  noticeText?: string;
  count?: number;
}
export type ThemePackageAssetIssue = 'missing' | 'too-large' | 'bad-image' | 'bad-font' | 'bad-license' | 'bad-icons' | 'bad-notice' | 'bad-video';
export interface ThemePackagePreview {
  packageId: string;
  name: string;
  colors: { light: ThemeValueMap; dark: ThemeValueMap };
  assets: { images: number; fonts: number; icons: number; bytes: number };
  licenses: ThemePackageLicense[];
  dropped: number;
  missingAssets: Array<{ path: string; reason: ThemePackageAssetIssue }>;
  systemFontNames: string[];
  thumbnail: string | null;
}
export type ThemePackageInspectResult = { ok: true; preview: ThemePackagePreview } | ThemePackageFailure;
