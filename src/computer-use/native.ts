import { join } from 'node:path';
import type { Bridge } from './bridge';
import type { Judge, Reader } from './judge';
import { nativeJudge } from './judge-native';

// The runner is dist/computer-use/runner.cjs; native/build.mjs puts the modules in dist/documents/native.
function addon(name: string) {
  return require(join(__dirname, '../documents/native', `computer-${name}-${process.platform}-${process.arch}.node`));
}

// A program without _NET_WM_NAME, such as xterm, gives a title outside ASCII as X compound text: ISO 2022
// escapes that switch the character set. The double byte sets arrive as ASCII pairs.
const sets: Record<string, string> = { '$(C': 'euc-kr', '$(B': 'euc-jp', '$B': 'euc-jp', '$(A': 'gbk', '$A': 'gbk' };
export function compoundText(text: string) {
  return text.replace(/\x1b(\$\(?[A-C]|\(B|%G|%@|-A)([^\x1b]*)/g, (_all, set: string, run: string) => {
    const encoding = sets[set];
    if (!encoding) return run;
    const bytes = Uint8Array.from(run, c => c > ' ' ? c.charCodeAt(0) | 0x80 : c.charCodeAt(0));
    return new TextDecoder(encoding).decode(bytes);
  });
}

export function createBridge(): Bridge {
  if (process.platform === 'win32') return addon('windows').createBridge();
  const bridge: Bridge = addon('linux').createBridge();
  const windows = bridge.windows.bind(bridge);
  bridge.windows = pid => windows(pid).map(w => ({ ...w, title: compoundText(w.title) }));
  return bridge;
}

export function createVision(): { judge: Judge; reader: Reader } {
  // Reading words in a picture needs their places, which the OCR module does not give yet.
  return { judge: nativeJudge(), reader: { read: () => [] } };
}
