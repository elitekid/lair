// Readable address for display only. Navigate, copy and store using the raw URL.
/** Percent-decode HTTP(S) and file URLs. Keep safe encoded originals on failure or decoded control or bidirectional control characters. */
export function displayUrl(raw: string): string {
  if (!/^(https?|file):/i.test(raw)) return raw;
  try {
    const decoded = decodeURI(raw);
    return /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\p{Bidi_Control}]/u.test(decoded) ? raw : decoded;
  } catch {
    return raw;
  }
}
