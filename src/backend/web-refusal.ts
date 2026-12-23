import { isAcpEngine } from '../logic/engines';
import { wire, WireError } from '../shared/i18n/wire';
import type { EngineCapabilities, EngineId, SessionWebPolicy } from '../shared/contracts';

export type WebRefusalKind = 'acp' | 'engine';

/** Classify send refusals when the engine lacks requested site scoping, following unsupported mode handling. Never block off (only engines without capability fields cannot disable web access). */
export function webRefusalKind(engine: EngineId, capabilities: EngineCapabilities, web: SessionWebPolicy | undefined): WebRefusalKind | undefined {
  if (!web?.sites?.length || web.off) return undefined;
  const caps = capabilities.web;
  if (caps && caps.sites !== 'none') return undefined;
  return isAcpEngine(engine) ? 'acp' : 'engine';
}

/** UI refusal error. Use webSites and webSitesAcp in ENGINE_TEXT.delegateResults for model text. */
export function webRefusalError(kind: WebRefusalKind): WireError {
  return new WireError(wire(kind === 'acp' ? 'wireWork.request.webSitesUnsupported.acp' : 'wireWork.request.webSitesUnsupported'));
}

/** Snapshot create-session web policy only for off or site restrictions. Reject unsupported site scoping. Return undefined if absent. */
export function createWebOf(request: { web?: SessionWebPolicy; engine?: EngineId }, capabilitiesOf: (engine: EngineId) => EngineCapabilities): SessionWebPolicy | undefined {
  const web = request.web && (request.web.off || request.web.sites?.length) ? structuredClone(request.web) : undefined;
  const engine = request.engine ?? 'codex';
  const refusal = web ? webRefusalKind(engine, capabilitiesOf(engine), web) : undefined;
  if (refusal) throw webRefusalError(refusal);
  return web;
}
