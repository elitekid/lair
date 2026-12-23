// Convert data URLs to Blobs without fetch for web copying in the enlarged viewer and capture downloads via the web bridge.

/**
 * Convert without fetch because the web workspace CSP connect-src blocks data: and fetch(data:) fails. Browser captures originate as data URLs.
 * Return null for non-base64 data.
 */
export function dataUrlBlob(url: string): Blob | null {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,/.exec(url);
  if (!match) return null;
  const body = url.slice(match[0].length);
  const decoder = Uint8Array as typeof Uint8Array & { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> };
  if (decoder.fromBase64) {
    try { return new Blob([decoder.fromBase64(body)], { type: match[1] }); }
    catch { /* Preserve existing atob validation and exceptions for malformed input. */ }
  }
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: match[1] });
}
