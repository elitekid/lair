import { join } from 'node:path';
import { MD_DIFF_BLOCK_LIMIT, MD_DIFF_CHAR_LIMIT, MD_DIFF_HISTORY_LIMIT, type MdDiffBridge } from '../shared/ipc-channels';
import { registerFilePreview } from './file-preview';

type NativeDiff = {
  align(a: Uint16Array, b: Uint16Array): Uint16Array;
  compareCode: MdDiffBridge['compareCodeLines'];
};
let native: NativeDiff | null | undefined;

function loadDiff() {
  if (native === undefined) {
    try {
      native = require(join(__dirname, '../documents/native', `md-diff-${process.platform}-${process.arch}.node`)) as NativeDiff;
    } catch {
      native = null;
    }
  }
  return native;
}

const alignMdBlocks: MdDiffBridge['alignMdBlocks'] = async (a, b) => {
  if (!(a instanceof Uint16Array && b instanceof Uint16Array) || a.length + b.length > MD_DIFF_BLOCK_LIMIT) return null;
  return loadDiff()?.align(a, b) ?? null;
};

export function registerPreviewIpc(deps: Parameters<typeof registerFilePreview>[0]) {
  deps.handle('lair:md-diff', (_event, a, b) => alignMdBlocks(a, b));
  deps.handle('lair:md-code-diff', (_event, texts, labels) => {
    if (!Array.isArray(texts) || texts.length < 2 || texts.length > MD_DIFF_HISTORY_LIMIT + 2 ||
        typeof labels !== 'boolean' || (!labels && texts.length !== 2)) return null;
    let size = 0;
    for (const text of texts) {
      if (typeof text !== 'string' || (size += text.length) > MD_DIFF_CHAR_LIMIT) return null;
    }
    return loadDiff()?.compareCode?.(texts, labels) ?? null;
  });
  return registerFilePreview(deps);
}
