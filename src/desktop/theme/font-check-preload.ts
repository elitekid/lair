// Font check preload. Try opening raw font bytes from the main process with FontFace and return only the result. Expose no APIs to the page.
import { ipcRenderer } from 'electron';

ipcRenderer.once('lair-font-check:bytes', async (_event, bytes: Uint8Array<ArrayBuffer>) => {
  let ok = false;
  try {
    const face = new FontFace('lair-font-check', bytes);
    await face.load();
    ok = true;
  } catch { ok = false; }
  ipcRenderer.send('lair-font-check:result', ok);
});
