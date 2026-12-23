import type { DocKind } from './types';

const IMAGE = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff']);
const TEXT = new Set([
  'txt', 'md', 'markdown', 'log', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'html', 'htm', 'css', 'ini', 'toml', 'cfg', 'conf', 'env', 'rst', 'tex', 'srt', 'vtt',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bat', 'ps1', 'sql', 'svg',
]);
const UNSUPPORTED = new Set(['pptx', 'ppt', 'hwp', 'hwpx', 'doc', 'xls', 'odt', 'ods', 'odp', 'rtf', 'pages', 'numbers', 'key', 'zip', 'epub']);

export function extensionOf(name: string): string {
  const start = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1;
  const dot = name.lastIndexOf('.');
  return dot > start ? name.slice(dot + 1).toLowerCase() : '';
}

/** Infer format from the extension. For unknown extensions, check for text when reading the file. */
export function kindOf(name: string): DocKind {
  const ext = extensionOf(name);
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx') return 'docx';
  if (ext === 'xlsx') return 'xlsx';
  if (ext === 'csv' || ext === 'tsv') return 'csv';
  if (IMAGE.has(ext)) return 'image';
  if (TEXT.has(ext)) return 'text';
  if (UNSUPPORTED.has(ext)) return 'unsupported';
  return 'unknown';
}
