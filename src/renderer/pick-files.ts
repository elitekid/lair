/** Open a hidden file input and return selected files or an empty list on cancellation. Shared by src/web/bridge.ts and multi-send.ts. */
export function pickLocalFiles(multiple: boolean, accept?: string): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    if (multiple) input.multiple = true;
    if (accept) input.accept = accept;
    input.addEventListener('change', () => resolve(input.files ? Array.from(input.files) : []), { once: true });
    // Cancellation fires cancel in place of change, so resolve with an empty list.
    input.addEventListener('cancel', () => resolve([]), { once: true });
    input.click();
  });
}
