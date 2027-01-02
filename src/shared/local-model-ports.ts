// Common local model ports in discovery order, shared by backend discovery and UI product labels.
// Ollama 11434, LM Studio 1234, llama.cpp 9931 (new default) and 8080 (old default, ambiguous with LocalAI and mlx-lm), vLLM 8000, Jan 1337,
// SGLang 30000, KoboldCpp 5001, text-generation-webui 5000, Lemonade 13305. Exclude GPT4All because it rejects streaming and tool calls.
import type { LocalProduct } from './requests/account-credits';

export const LOCAL_PORT_PRODUCTS: ReadonlyArray<readonly [port: number, product: LocalProduct | undefined]> = [
  [11434, 'ollama'], [1234, 'lmstudio'], [9931, 'llamacpp'], [8080, undefined], [8000, 'vllm'], [1337, 'jan'], [30000, 'sglang'], [5001, 'koboldcpp'], [5000, 'tgwebui'], [13305, 'lemonade'],
];

/** Maximum baseUrls per local-model-scan. The backend drops extras and the UI sends batches of this size. */
export const LOCAL_SCAN_MAX_URLS = 16;

/** Local hosts (lowercase URL.hostname). Infer products only for known ports on these hosts. */
export const LOCAL_LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** Name of the account the app makes for the model server it turns on itself. A number follows when the name is taken. */
export const OWN_LOCAL_ACCOUNT_NAME = 'Local · Lair';
