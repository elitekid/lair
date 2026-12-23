// TypeScript fallback for large code diffs. Accept only a pair of strings encoding line numbers.
import { diff } from '@codemirror/merge';

self.onmessage = ({ data: [left, right] }: MessageEvent<[string, string]>) => {
  self.postMessage(diff(left, right));
};
