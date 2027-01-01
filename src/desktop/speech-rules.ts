// Loads the Pruv rules for transcribed text, model selection and WAV conversion.
import { join } from 'node:path';
import type { SpeechModelId, SpeechWord } from '../shared/speech-types';

interface ModelFacts { chosen: string; installed: readonly string[]; memoryBytes: number; unifiedGpu: boolean; vramBytes: number }
interface SpeechRules {
  spokenText(language: string, text: string): string;
  tidy(text: string, removeFillers: boolean, words: readonly SpeechWord[]): string;
  hasGpu(unifiedGpu: boolean, vramBytes: number): boolean;
  hasAvx2(cpuinfo: string): boolean;
  chooseModel(facts: ModelFacts): string;
  invented(text: string, voicedMs: number): boolean;
  decodeWave(bytes: Buffer): Buffer<ArrayBuffer>;
  liveEvent(provider: string, kind: string): number;
  liveReply(state: number, input: number): number;
}

let loaded: SpeechRules | undefined;

function rules(): SpeechRules {
  if (!loaded) {
    const file = join(__dirname, '../documents/native', `speech-rules-${process.platform}-${process.arch}.node`);
    const api: SpeechRules = require(file);
    if (typeof api.spokenText !== 'function' || typeof api.tidy !== 'function' || typeof api.chooseModel !== 'function' || typeof api.invented !== 'function'
      || typeof api.hasGpu !== 'function' || typeof api.hasAvx2 !== 'function' || typeof api.decodeWave !== 'function'
      || typeof api.liveEvent !== 'function' || typeof api.liveReply !== 'function') {
      throw new Error(`Invalid speech-rules native module: ${file}`);
    }
    loaded = api;
  }
  return loaded;
}

export const tidy = (text: string, removeFillers: boolean, words: readonly SpeechWord[]): string => rules().tidy(text, removeFillers, words);
export const hasGpu = (unifiedGpu: boolean, vramBytes: number): boolean => rules().hasGpu(unifiedGpu, vramBytes);
export const hasAvx2 = (cpuinfo: string): boolean => rules().hasAvx2(cpuinfo);
export const chooseModel = (facts: ModelFacts): SpeechModelId => rules().chooseModel(facts) as SpeechModelId;
export const invented = (text: string, voicedMs: number): boolean => rules().invented(text, voicedMs);

export const liveEvent = (provider: string, kind: string): number => rules().liveEvent(provider, kind);
export const liveReply = (state: number, input: number): number => rules().liveReply(state, input);

export function spokenText(language: 'ko' | 'en', text: string): string {
  if (!/[\ud800-\udfff]/u.test(text)) return rules().spokenText(language, text);
  // Preserve lone UTF-16 surrogates across UTF-8, including literal replacement characters.
  const originals = text.match(/[\ud800-\udfff\ufffd]/gu)!;
  const spoken = rules().spokenText(language, text.replace(/[\ud800-\udfff]/gu, '\ufffd'));
  let index = 0;
  return spoken.replace(/\ufffd/g, () => originals[index++]!);
}

export function decodeWave(bytes: Buffer): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = rules().decodeWave(bytes);
  return byteLength === buffer.byteLength ? buffer : buffer.slice(byteOffset, byteOffset + byteLength);
}
