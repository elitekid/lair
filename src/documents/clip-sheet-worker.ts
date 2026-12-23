// Use a separate contact sheet worker (worker_threads) to avoid queuing behind long document tasks such as OCR.
// Receives {id, cells:[{path, number, label}]}. Returns {id, ok:true, bytes} or {id, ok:false, error}.
import { readFile } from 'node:fs/promises';
import { parentPort } from 'node:worker_threads';
import { renderClipSheet } from './clip-sheet';

const port = parentPort;

interface SheetRequest { id: number; cells: Array<{ path: string; number: number; label: string }> }

if (port) {
  port.on('message', (request: SheetRequest) => {
    void (async () => {
      try {
        const cells = await Promise.all(request.cells.map(async cell => ({ jpeg: await readFile(cell.path), number: cell.number, label: cell.label })));
        const bytes = renderClipSheet(cells);
        port.postMessage({ id: request.id, ok: true, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
      } catch (error) {
        port.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });
}
