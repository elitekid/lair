import { wire, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import { contextWarnOf, ollamaShowContexts } from './local-context';
import { LOCAL_PROVIDER_KINDS, type LocalProviderSetting, type LocalProviderView, type LocalModelView, type EngineModel } from '../shared/contracts';

const object = (v: unknown): Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {};
const positive = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const modelList = (v: unknown): Record<string, any>[] => { if (!Array.isArray(v)) throw new WireError(wire('wireEngine.local.listFormat'), '공급처 모델 목록 형식을 읽지 못했습니다.'); return v.map(object); };
const array = (v: unknown): Record<string, any>[] => Array.isArray(v) ? v.map(object) : [];
const names = { ollama: 'Ollama', lmstudio: 'LM Studio', llamacpp: 'llama.cpp' };

export function normalizeLocalProviderSettings(value: unknown): LocalProviderSetting[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new WireError(wire('wireEngine.local.settingsList'), '로컬 모델 공급처 설정은 목록으로 입력해야 합니다.');
  if (value.length > 8) throw new WireError(wire('wireEngine.local.max8'), '로컬 모델 공급처는 최대 8개까지 등록할 수 있습니다.');
  const seen = new Set<string>();
  return value.map(entry => {
    const v = object(entry);
    if (typeof v.id !== 'string' || !/^[a-z0-9-]{1,24}$/.test(v.id) || seen.has(v.id)) throw new WireError(wire('wireEngine.local.idRule'), '공급처 ID는 중복 없는 영문 소문자·숫자·하이픈 1~24자로 입력하세요.');
    if (!LOCAL_PROVIDER_KINDS.includes(v.kind) || typeof v.enabled !== 'boolean') throw new WireError(wire('wireEngine.local.kindEnabled'), '공급처 종류와 사용 여부를 확인하세요.');
    let url: URL;
    try { if (typeof v.baseUrl !== 'string') throw new Error(); url = new URL(v.baseUrl); } catch { throw new WireError(wire('wireEngine.local.addressHttp'), '공급처 주소를 올바른 HTTP 또는 HTTPS 주소로 입력하세요.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)
      || /[?#]/.test(v.baseUrl) || /^https?:\/\/[^/]*@/i.test(v.baseUrl)) throw new WireError(wire('wireEngine.local.addressParts'), '공급처 주소에는 사용자 정보·경로·쿼리·조각을 넣을 수 없습니다.');
    seen.add(v.id);
    return { id: v.id, kind: v.kind, baseUrl: url.origin, enabled: v.enabled };
  });
}

class Unreachable extends WireError {}
class HttpFailure extends WireError { constructor(readonly status: number) { super(wire('wireEngine.local.httpStatus', { status }), `HTTP ${status} 응답을 받았습니다.`); } }
async function request(base: string, path: string, signal?: AbortSignal, data?: unknown): Promise<Record<string, any>> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => controller.abort(), 3000);
  let received = false;
  try {
    const response = await fetch(`${base}${path}`, { signal: controller.signal, redirect: 'manual',
      ...(data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }) });
    received = true;
    if (!response.ok) { await response.body?.cancel(); throw new HttpFailure(response.status); }
    if (Number(response.headers.get('content-length')) > 2 * 1024 * 1024) { await response.body?.cancel(); throw new WireError(wire('wireEngine.local.over2mb'), '공급처 응답이 2MB를 넘었습니다.'); }
    const reader = response.body?.getReader();
    if (!reader) throw new WireError(wire('wireEngine.local.noBody'), '공급처 응답 본문이 없습니다.');
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) {
        const next = await reader.read(); if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > 2 * 1024 * 1024) { await reader.cancel(); throw new WireError(wire('wireEngine.local.over2mb'), '공급처 응답이 2MB를 넘었습니다.'); }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new WireError(wire('wireEngine.local.responseFormat'), '공급처 응답 형식을 읽지 못했습니다.');
    return object(parsed);
  } catch (e) {
    if (signal?.aborted) throw Object.assign(new Error('공급처 확인을 중지했습니다.'), { name: 'AbortError' });
    if (!received || controller.signal.aborted) throw new Unreachable(wire('wireEngine.local.unreachable'), '공급처에 연결할 수 없거나 응답 시간이 초과되었습니다.');
    if (e instanceof HttpFailure) throw e;
    throw new WireError(wire('wireEngine.local.unreadable'), '공급처 응답을 읽지 못했습니다.');
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

/** One model currently loaded according to Ollama /api/ps. Sizes are bytes, with sizeVram indicating the GPU-resident portion. */
export interface OllamaLoadedModel { name: string; size: number; sizeVram: number }

/** List loaded Ollama models for resource monitoring via the shared request helper and /api/ps. Throw on server unavailability or abort. */
export async function listOllamaLoaded(baseUrl: string, signal?: AbortSignal): Promise<OllamaLoadedModel[]> {
  return array((await request(baseUrl, '/api/ps', signal)).models).flatMap(item => {
    const name = typeof item.name === 'string' && item.name ? item.name : item.model;
    if (typeof name !== 'string' || !name) return [];
    const size = typeof item.size === 'number' && item.size > 0 ? item.size : 0;
    return [{ name, size, sizeVram: typeof item.size_vram === 'number' && item.size_vram > 0 ? item.size_vram : 0 }];
  });
}

/** Unload one Ollama model with keep_alive 0 for resource monitoring. Leave the server running and throw on failure. */
export async function unloadOllamaModel(baseUrl: string, model: string, signal?: AbortSignal): Promise<void> {
  await request(baseUrl, '/api/generate', signal, { model, keep_alive: 0 });
}

export async function checkLocalProviders(list: LocalProviderSetting[], signal?: AbortSignal): Promise<LocalProviderView[]> {
  return Promise.all(list.map(async setting => {
    const view: LocalProviderView = { ...setting, state: 'ok', models: [] };
    if (!setting.enabled) return view;
    view.checkedAt = new Date().toISOString();
    const get = (path: string, data?: unknown) => request(setting.baseUrl, path, signal, data);
    const model = (name: string, values: Partial<LocalModelView> = {}): LocalModelView => {
      const context = positive(values.context);
      return { name, engineModel: `lair-${setting.id}/${name}`, contextSource: 'unknown', ...values,
        warn: contextWarnOf(context) };
    };
    try {
      if (setting.kind === 'ollama') {
        const version = await get('/api/version'); if (typeof version.version === 'string') view.version = version.version;
        const tags = modelList((await get('/api/tags')).models);
        const ps = array((await get('/api/ps')).models);
        for (const tag of tags) {
          const name = typeof tag.name === 'string' ? tag.name : tag.model; if (typeof name !== 'string' || !name) continue;
          const show = await get('/api/show', { model: name });
          const { max: maxContext, set: context } = ollamaShowContexts(show);
          const running = ps.find(item => item.name === name || item.model === name);
          view.models.push(model(name, { maxContext, context, contextSource: context ? 'model' : 'unknown', observedContext: positive(running?.context_length),
            ...(Array.isArray(show.capabilities) ? { tools: show.capabilities.includes('tools') } : {}) }));
        }
      } else if (setting.kind === 'lmstudio') {
        let response; let v1 = true;
        try { response = await get('/api/v1/models'); }
        catch (e) { if (!(e instanceof HttpFailure) || ![404, 405, 501].includes(e.status)) throw e; v1 = false; response = await get('/api/v0/models'); }
        for (const item of modelList(response.models ?? response.data)) {
          if (item.type === 'embedding' || item.type === 'embeddings') continue;
          const name = item.key ?? item.id; if (typeof name !== 'string' || !name) continue;
          // Avoid inferring the next request's context when instances of different sizes coexist.
          const contexts = array(item.loaded_instances).map(instance => positive(object(instance.config).context_length));
          const context = v1 && contexts.length && contexts.every(n => n !== undefined && n === contexts[0]) ? contexts[0] : undefined;
          view.models.push(model(name, { maxContext: positive(item.max_context_length), context, contextSource: context ? 'loaded' : 'unknown' }));
        }
      } else {
        const models = modelList((await get('/v1/models')).data);
        const context = positive(object((await get('/props')).default_generation_settings).n_ctx);
        for (const item of models) if (typeof item.id === 'string' && item.id) view.models.push(model(item.id, {
          maxContext: positive(object(item.meta).n_ctx_train), context, contextSource: context ? 'server' : 'unknown' }));
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      view.state = e instanceof Unreachable ? 'unreachable' : 'error';
      view.detail = e instanceof Error ? e.message : '공급처 응답을 읽지 못했습니다.';
      const i18n: WireText | undefined = wireOf(e) ?? (e instanceof Error ? undefined : wire('wireEngine.local.unreadable'));
      if (i18n) view.detailI18n = i18n;
      view.models = [];
    }
    return view;
  }));
}

export function opencodeProviderConfig(views: LocalProviderView[]): Record<string, unknown> {
  return Object.fromEntries(views.filter(v => v.enabled && v.state === 'ok').map(v => [`lair-${v.id}`, {
    npm: '@ai-sdk/openai-compatible', name: `${names[v.kind]} (Lair)`, options: { baseURL: `${v.baseUrl}/v1` },
    models: Object.fromEntries(v.models.map(m => [m.name, { name: m.name, ...(m.context ? { limit: { context: m.context, output: Math.min(16384, Math.floor(m.context / 4)) } } : {}) }])) }]));
}
export function localModelInfo(views: LocalProviderView[], engineModel: string): EngineModel['local'] | undefined {
  for (const v of views) { const m = v.models.find(m => m.engineModel === engineModel); if (m) return { providerId: v.id, kind: v.kind, context: m.context, warn: m.warn }; }
  return undefined;
}
