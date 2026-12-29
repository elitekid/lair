/** Trim and strip control characters like the native memory save, on one line with line breaks replaced by a space. */
export function singleLineMemory(text: string): string | undefined {
  const clean = text
    .replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
  return clean || undefined;
}
