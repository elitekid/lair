import { parentPort, workerData } from 'node:worker_threads';

export interface BlurRequest {
  pixels: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  sigma: number;
  jpeg: boolean;
  modulePath: string;
}

export interface BlurResult {
  pixels: Uint8Array<ArrayBuffer>;
  transparent: boolean;
}

// One request per thread. No open port listener or module kept by the main process.
const { pixels, width, height, sigma, jpeg, modulePath }: BlurRequest = workerData;
let native: { blur(data: Uint8Array, w: number, h: number, sigma: number, jpeg: boolean): boolean } | undefined;
try {
  native = require(modulePath);
} catch {
  // Only a failed module load disables native blur for later requests.
  parentPort!.postMessage(null);
}
if (native) {
  const transparent = native.blur(pixels, width, height, sigma, jpeg);
  parentPort!.postMessage({ pixels, transparent } satisfies BlurResult, [pixels.buffer]);
}
