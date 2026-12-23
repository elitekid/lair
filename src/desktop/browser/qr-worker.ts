import { parentPort } from 'node:worker_threads';
import jsQR from 'jsqr';

/**
 * qr-read.ts creates one QR decoding worker per request.
 * Accept { data: RGBA, width, height } and return text or null. Try dontInvert once then onlyInvert once.
 */

interface QrJob { data: Uint8ClampedArray; width: number; height: number }

parentPort?.once('message', (job: QrJob) => {
  let text: string | null = null;
  try {
    const first = jsQR(job.data, job.width, job.height, { inversionAttempts: 'dontInvert' })
      ?? jsQR(job.data, job.width, job.height, { inversionAttempts: 'onlyInvert' });
    text = first ? first.data : null;
  } catch { text = null; }
  parentPort?.postMessage(text);
});
