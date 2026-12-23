export const formatBytes = (value: number): string => value < 1024 ? `${value}B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)}KB` : `${(value / 1024 / 1024).toFixed(1)}MB`;
/** Strip path separators and control characters, trim surrounding dots and spaces and default to download if empty. */
const stripDownloadName = (name: string): string => name.replace(/[\\/]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/^[.\s]+|[.\s]+$/g, '');
export const safeDownloadName = (name: string): string => {
  const cleaned = stripDownloadName(name).slice(0, 200).replace(/[.\s]+$/g, '');
  return cleaned || 'download';
};
/** For events and lists, sanitize and redact before truncating to 100 characters to avoid exposing partial keys. safeDownloadName handles disk names. */
export const shownDownloadName = (name: string, redact: (text: string) => string): string => redact(stripDownloadName(name)).slice(0, 100) || 'download';
