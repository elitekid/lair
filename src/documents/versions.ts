import { createHash } from 'node:crypto';
import { DOC_LIMITS } from './types';

// Component versions and settings define the extractor version. Any change creates a new extraction even for identical input.
// scripts/build.mjs checks component versions against the pins in package.json at build time.
export const PARTS = {
  // Outside macOS, Pruv bridge/ocr statically links this Tesseract version from the same source as tesseract.js-core 7.0.0.
  ocr: 'pruv-tesseract-2a9c1c49',
  langData: 'kor+eng 4.0.0_best_int',
} as const;

/** Increment when chunking, location or text generation rules change. */
export const EXTRACTOR_REVISION = 2;

// Existing non-PDF keys include the original component table. Only PDFs use the new key.
const extractorTag = (pdf: boolean) => [
  `rev${EXTRACTOR_REVISION}`,
  pdf ? 'pruv-pdf6' : 'pdfjs6.3.289',
  ...(process.platform === 'darwin' ? ['vision-accurate-v1'] : [PARTS.ocr, PARTS.langData]),
  'pruv-office1',
  `chunk${DOC_LIMITS.chunkChars}`, `scan${DOC_LIMITS.ocrPages}`,
].join(';');

const nonPdfVersion = extractorTag(false);
const pdfVersion = extractorTag(true);
export const extractorVersionFor = (kind: string) => kind === 'pdf' ? pdfVersion : nonPdfVersion;

export const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

/**
 * The 64-digit hex extraction key combines source version, format, format-specific inputs and extractor version.
 * Identical bytes yield different versions for different formats (txt, csv), delimiter detection (.tsv) or sheet names (filenames).
 */
export const extractVersionOf = (sourceVersion: string, kind: string, variant = ''): string =>
  sha256(`${sourceVersion}\n${kind}\n${variant}\n${extractorVersionFor(kind)}`);

export const VERSION_PATTERN = /^[0-9a-f]{64}$/;
