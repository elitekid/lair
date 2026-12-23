// Return selected text to remote viewers on copy or cut shortcuts.
// Read selection before dispatch because cutting removes it. The key still performs the local clipboard action.

/** Omit text exceeding this UTF-16 length to bound individual response size. */
const REMOTE_COPY_MAX = 1_000_000;

/**
 * Read selection in the focused document including same-origin iframes. Use field ranges for inputs and textareas and document selection elsewhere.
 * Return empty text for password fields and cross-origin iframes. Page copy also blocks password fields.
 */
const SELECTED_TEXT = `(() => {
  let doc = document;
  for (let depth = 0; depth < 16; depth++) {
    let active = doc.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    if (active && (active.tagName === 'IFRAME' || active.tagName === 'FRAME')) {
      let inner = null;
      try { inner = active.contentDocument; } catch (_) { inner = null; }
      if (!inner) return '';
      doc = inner;
      continue;
    }
    if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      if (active.type === 'password') return '';
      let start = null;
      let end = null;
      try { start = active.selectionStart; end = active.selectionEnd; } catch (_) { start = null; }
      if (typeof start === 'number' && typeof end === 'number') return end > start ? active.value.slice(start, end) : '';
    }
    const selection = doc.getSelection();
    return selection ? selection.toString() : '';
  }
  return '';
})()`;

/** Enforce the limit in-page to avoid transferring oversized text. */
const SELECTION_EXPRESSION = `(() => { const text = ${SELECTED_TEXT}; return text.length > ${REMOTE_COPY_MAX} ? '' : text; })()`;

type Send = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Return undefined for missing, unreadable or oversized selections and still dispatch the key. */
export async function readRemoteSelection(send: Send): Promise<string | undefined> {
  try {
    const reply = await send('Runtime.evaluate', { expression: SELECTION_EXPRESSION, returnByValue: true, silent: true });
    const value = (reply.result as { value?: unknown } | undefined)?.value;
    return typeof value === 'string' && value !== '' && value.length <= REMOTE_COPY_MAX ? value : undefined;
  } catch {
    return undefined;
  }
}
