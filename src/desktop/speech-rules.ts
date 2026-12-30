// Loads the Pruv rules for transcribed text and the default model. The decisions live in native/speech-rules.
import { join } from 'node:path';
import type { SpeechModelId, SpeechWord } from '../shared/speech-types';

interface ModelFacts { chosen: string; installed: readonly string[]; memoryBytes: number; gpu: boolean }
interface SpeechRules {
  tidy(text: string, removeFillers: boolean, words: readonly SpeechWord[]): string;
  chooseModel(facts: ModelFacts): string;
  invented(text: string, voicedMs: number): boolean;
}

let loaded: SpeechRules | undefined;

function rules(): SpeechRules {
  if (!loaded) {
    const file = join(__dirname, '../documents/native', `speech-rules-${process.platform}-${process.arch}.node`);
    const api: SpeechRules = require(file);
    if (typeof api.tidy !== 'function' || typeof api.chooseModel !== 'function' || typeof api.invented !== 'function') {
      throw new Error(`Invalid speech-rules native module: ${file}`);
    }
    loaded = api;
  }
  return loaded;
}

export const tidy = (text: string, removeFillers: boolean, words: readonly SpeechWord[]): string => rules().tidy(text, removeFillers, words);
export const chooseModel = (facts: ModelFacts): SpeechModelId => rules().chooseModel(facts) as SpeechModelId;
export const invented = (text: string, voicedMs: number): boolean => rules().invented(text, voicedMs);
