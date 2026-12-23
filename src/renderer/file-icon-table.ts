// Shared extension mappings to Phosphor icons and color kinds for inline icons (icon-render.ts), large page icons, library cards and rows.
// Read theme extension overrides (icons.files) only here. Replace them via setFileIconOverrides only on theme changes.
// Store names only. app.css defines dark and light --kind-<kind> variables and .fi-<kind> and .kind-<kind> rules.
import type { THEME_FILE_KINDS } from '../shared/theme-catalog.js';

const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

const EXT: Record<string, string> = {
  "pdf": "file-pdf", "doc": "file-doc", "docx": "file-doc", "rtf": "file-doc", "odt": "file-doc", "txt": "file-text", "log": "file-text",
  "md": "file-md", "markdown": "file-md", "xls": "file-xls", "xlsx": "file-xls", "ods": "file-xls", "csv": "file-csv", "tsv": "file-csv",
  "ppt": "file-ppt", "pptx": "file-ppt", "key": "file-ppt", "odp": "file-ppt",
  "js": "file-js", "mjs": "file-js", "cjs": "file-js", "ts": "file-ts", "mts": "file-ts", "cts": "file-ts", "jsx": "file-jsx", "tsx": "file-tsx",
  "py": "file-py", "rs": "file-rs", "c": "file-c", "h": "file-c", "cpp": "file-cpp", "cc": "file-cpp", "cxx": "file-cpp", "hpp": "file-cpp", "hxx": "file-cpp",
  "cs": "file-c-sharp", "html": "file-html", "htm": "file-html", "css": "file-css", "scss": "file-css", "sass": "file-css", "less": "file-css",
  "vue": "file-vue", "sql": "file-sql", "db": "file-sql", "sqlite": "file-sql",
  "yaml": "file-ini", "yml": "file-ini", "toml": "file-ini", "ini": "file-ini", "conf": "file-ini", "env": "file-ini", "xml": "file-ini",
  "json": "file-code", "json5": "file-code", "go": "file-code", "rb": "file-code", "java": "file-code", "php": "file-code", "sh": "file-code",
  "zsh": "file-code", "bash": "file-code", "swift": "file-code", "kt": "file-code", "dart": "file-code", "lua": "file-code",
  "png": "file-png", "jpg": "file-jpg", "jpeg": "file-jpg", "jfif": "file-jpg", "svg": "file-svg",
  "gif": "file-image", "webp": "file-image", "bmp": "file-image", "ico": "file-image", "heic": "file-image", "avif": "file-image", "tiff": "file-image",
  "mp4": "file-video", "webm": "file-video", "mov": "file-video", "m4v": "file-video", "mkv": "file-video", "avi": "file-video", "ogv": "file-video",
  "mp3": "file-audio", "wav": "file-audio", "m4a": "file-audio", "ogg": "file-audio", "oga": "file-audio", "flac": "file-audio", "aac": "file-audio",
  "opus": "file-audio", "weba": "file-audio",
  "zip": "file-zip", "tar": "file-archive", "gz": "file-archive", "tgz": "file-archive", "rar": "file-archive", "7z": "file-archive", "bz2": "file-archive", "xz": "file-archive",
  "exe": "file-dashed", "dmg": "file-dashed", "app": "file-dashed", "bin": "file-dashed", "deb": "file-dashed", "pkg": "file-dashed", "msi": "file-dashed",
  "iso": "file-dashed", "wasm": "file-dashed",
  "ttf": "file", "otf": "file", "woff": "file", "woff2": "file", "eot": "file",
};
const KIND: Record<string, string> = { "image": "file-image", "video": "file-video", "audio": "file-audio", "doc": "file-text", "code": "file-code", "other": "file" };


export type FileTone = typeof THEME_FILE_KINDS[number];

const TONE_EXTS: Readonly<Record<FileTone, readonly string[]>> = {
  pdf: ['pdf'],
  doc: ['doc', 'docx', 'rtf', 'odt', 'txt', 'log', 'md', 'markdown'],
  sheet: ['xls', 'xlsx', 'ods', 'csv', 'tsv'],
  slide: ['ppt', 'pptx', 'key', 'odp'],
  code: ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'jsx', 'tsx', 'py', 'rs', 'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hxx', 'cs', 'html', 'htm', 'css', 'scss', 'sass', 'less',
    'vue', 'sql', 'yaml', 'yml', 'toml', 'ini', 'conf', 'env', 'xml', 'json', 'json5', 'go', 'rb', 'java', 'php', 'sh', 'zsh', 'bash', 'swift', 'kt', 'dart', 'lua'],
  video: ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi', 'ogv'],
  audio: ['mp3', 'wav', 'm4a', 'ogg', 'oga', 'flac', 'aac', 'opus', 'weba'],
  archive: ['zip', 'tar', 'gz', 'tgz', 'rar', '7z', 'bz2', 'xz'],
};
const TONE_BY_EXT: Readonly<Record<string, FileTone>> = Object.fromEntries(
  (Object.entries(TONE_EXTS) as Array<[FileTone, readonly string[]]>).flatMap(([tone, exts]) => exts.map(ext => [ext, tone] as const)),
);
/** Fallback colors by backend kind for unmapped extensions. image and other have no color. */
const TONE_BY_KIND: Readonly<Record<string, FileTone>> = { video: 'video', audio: 'audio', doc: 'doc', code: 'code' };

/** Invert the extension table once to map icons to colors. Overridden extensions follow their icon's color. */
const TONE_BY_ICON: Readonly<Record<string, FileTone>> = Object.fromEntries(
  Object.entries(TONE_BY_EXT).flatMap(([ext, tone]) => { const name = own(EXT, ext); return name ? [[name, tone] as const] : []; }),
);
/** Theme extension overrides by icon name. */
let overrides: Readonly<Record<string, string>> = {};
export function setFileIconOverrides(next: Readonly<Record<string, string>>): void {
  overrides = next;
}

/** Lowercase suffix after the last dot. Empty for no dot or only a leading dot as in .gitignore. */
export const extOf = (filename: string): string => {
  const name = String(filename || '');
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

/** Choose Phosphor names for inline and large icons by extension, then kind, then generic file. */
export function fileIconName(filename: string, kind?: string): string {
  const ext = extOf(filename);
  return own(overrides, ext) || own(EXT, ext) || (kind && ext ? own(KIND, kind) : '') || 'file'; // Ignore backend kinds derived from treating an entire extensionless name as its extension.
}

/** Color kind or undefined for no color if neither table nor kind matches. */
export function fileTone(filename: string, kind?: string): FileTone | undefined {
  const ext = extOf(filename);
  if (!ext) return undefined; // Leave extensionless names uncolored even if the backend treats the entire name as an extension.
  const mapped = own(overrides, ext);
  return (mapped ? own(TONE_BY_ICON, mapped) : undefined) ?? own(TONE_BY_EXT, ext) ?? (kind ? own(TONE_BY_KIND, kind) : undefined);
}
