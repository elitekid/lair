// For remote browser copy and cut, write the host's selection to this device's clipboard.
// Browsers require a user gesture to start clipboard writes. Invoke during key handling and receive text later.

/**
 * Return a receiver that writes incoming text to the local clipboard. Call during key handling.
 * With ClipboardItem, start writing immediately with a text promise for browsers like Safari that block writes outside gestures.
 * If unavailable or unsuccessful, try writeText after receipt, then a hidden text box copy command. Write nothing without text (no selection, older host or failed input).
 */
/** Sequence of the latest copy with text. Empty copies get no sequence so they preserve earlier text. */
let latest = 0;

export function remoteCopyReceiver(keys: HTMLTextAreaElement, failed: () => void): (text: string | undefined) => void {
  let turn = 0;
  let receive: (text: string | undefined) => void = () => undefined;
  const text = new Promise<string | undefined>(done => { receive = done; });
  const win = keys.ownerDocument.defaultView;
  const clipboard = win?.navigator.clipboard;
  const Item = win?.ClipboardItem;
  // Check before each fallback write so a late earlier copy cannot overwrite a newer copy with text.
  const fallback = async (value: string): Promise<void> => {
    if (turn !== latest) return;
    try {
      if (!clipboard?.writeText) throw new Error('no clipboard');
      await clipboard.writeText(value);
    } catch {
      if (turn === latest && !copyCommand(keys, value)) failed();
    }
  };
  const later = (): void => { void text.then(value => (value === undefined ? undefined : fallback(value))); };
  if (clipboard?.write && Item) {
    try {
      const blob = text.then(value => {
        if (value === undefined) throw new Error('no text');
        return new Blob([value], { type: 'text/plain' });
      });
      blob.catch(() => undefined);
      clipboard.write([new Item({ 'text/plain': blob })]).catch(later);
    } catch {
      later();
    }
  } else {
    later();
  }
  return value => {
    if (value !== undefined) turn = ++latest;
    receive(value);
  };
}

/** Run the copy command on a hidden text box. Restore focus only if it remains there. */
function copyCommand(keys: HTMLTextAreaElement, value: string): boolean {
  const doc = keys.ownerDocument;
  const box = doc.createElement('textarea');
  box.value = value;
  box.setAttribute('readonly', '');
  box.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
  const before = doc.activeElement as HTMLElement | null;
  doc.body.append(box);
  let done = false;
  try {
    box.select();
    done = doc.execCommand('copy');
  } catch {
    done = false;
  } finally {
    const stillHere = doc.activeElement === box;
    box.remove();
    if (stillHere) (before ?? keys).focus({ preventScroll: true });
  }
  return done;
}
