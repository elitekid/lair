// Pin each download to an immutable revision and verify it before installation.
export const SPEECH_MODELS = [
  {
    id: 'whisper-turbo', name: 'Whisper Turbo', engine: 'whisper',
    file: 'ggml-large-v3-turbo-q5_0.bin', bytes: 574_041_195,
    sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin',
  },
  {
    id: 'cohere-nano', name: 'Cohere Transcribe 2 Nano', engine: 'transcribe',
    file: 'cohere-transcribe-2.0-nano-Q8_0.gguf', bytes: 527_797_280,
    sha256: '2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89',
    url: 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/e964315c3683c5c767418452ccce0819f455ac11/cohere-transcribe-2.0-nano-Q8_0.gguf',
  },
  {
    id: 'cohere-2b', name: 'Cohere Transcribe 2B', engine: 'transcribe',
    file: 'cohere-transcribe-2.0-Q8_0.gguf', bytes: 2_352_361_856,
    sha256: '5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca',
    url: 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/c5ee570b152bafdede71a08da15a10526d889209/cohere-transcribe-2.0-Q8_0.gguf',
  },
  {
    id: 'koasr-nano', name: 'KoASR Nano', engine: 'transcribe', experimental: true,
    file: 'koasr-nano-450m-v5.1.3-Q8_0.gguf', bytes: 527_797_280,
    sha256: '6d622caeccf1562ae0ba5a58f62c0210abed43f0be16b093015fbf25ab18c93d',
    url: 'https://huggingface.co/minpeter/koasr-nano-450m-gguf/resolve/f052263e538c844f503483e1acc9aaec262c75d9/koasr-nano-450m-v5.1.3-Q8_0.gguf',
  },
] as const;
