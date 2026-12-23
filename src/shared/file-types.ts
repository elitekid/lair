// Extension map matching production Lair's server/file-index.js KIND_BY_EXT and LairFileTypes. Shared by file library filters and the UI.
const KIND_BY_EXT: Record<string, string> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  svg: 'image', bmp: 'image', ico: 'image', heic: 'image', avif: 'image', tiff: 'image', tif: 'image', jfif: 'image',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video', m4v: 'video', ogv: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio', aac: 'audio', opus: 'audio', oga: 'audio', weba: 'audio',
  md: 'doc', txt: 'doc', pdf: 'doc', docx: 'doc', doc: 'doc', csv: 'doc', xlsx: 'doc', xls: 'doc', rtf: 'doc', odt: 'doc', ppt: 'doc', pptx: 'doc',
  js: 'code', ts: 'code', jsx: 'code', tsx: 'code', py: 'code', go: 'code',
  rs: 'code', rb: 'code', java: 'code', c: 'code', cpp: 'code', h: 'code', hpp: 'code',
  sh: 'code', zsh: 'code', bash: 'code', json: 'code', yaml: 'code', yml: 'code',
  toml: 'code', html: 'code', css: 'code', scss: 'code', sql: 'code', xml: 'code',
  php: 'code', swift: 'code', kt: 'code', dart: 'code', lua: 'code',
};

/** Office extensions eligible for first-page thumbnails from the OS or the ZIP's docProps/thumbnail fallback. Shared by backend checks and UI requests. */
export const OFFICE_THUMBNAIL_EXTENSIONS: readonly string[] = ['docx', 'xlsx', 'pptx'];

export function fileExt(name: string): string {
  return (name || '').split('.').pop()?.toLowerCase() || '';
}

export function fileKind(name: string): string {
  return KIND_BY_EXT[fileExt(name)] || 'other';
}

export function normalizeQuery(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export function matchesFileName(name: string, query: string): boolean {
  if (!query) return true;
  return normalizeQuery(name).includes(normalizeQuery(query));
}
