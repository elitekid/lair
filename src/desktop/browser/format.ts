import { browserNative } from './library-native';

export const formatBytes = (value: number): string => value < 1024 ? `${value}B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)}KB` : `${(value / 1024 / 1024).toFixed(1)}MB`;
/** Preserve a possible lone surrogate at the 200-unit boundary. */
export const safeDownloadName = (name: string): string =>
  String.fromCharCode(...browserNative<{ fsDownloadName(raw: string): number[] }>().fsDownloadName(name));

const stripDownloadName = (name: string): string => name.replace(/[\\/]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/^[.\s]+|[.\s]+$/g, '');

/** For events and lists, sanitize and redact before truncating to 100 characters to avoid exposing partial keys. safeDownloadName handles disk names. */
export const shownDownloadName = (name: string, redact: (text: string) => string): string => redact(stripDownloadName(name)).slice(0, 100) || 'download';
