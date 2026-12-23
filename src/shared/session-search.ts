// Session search result types re-exported by contracts.ts.
import type { EngineId } from './core-types';

/** Past request and result matches include location, target message marker and surrounding snippets. */
export type SearchWhere = 'prompt' | 'reply' | 'steer' | 'attachment' | 'result' | 'delegation' | 'tool';
export interface SearchHit { turnId: string; target: string; where: SearchWhere; snippet: string; at: string }
export interface SearchSession { sessionId: string; title: string; engine: EngineId; updatedAt: string; titleMatch: boolean; hits: SearchHit[]; more: number }
/** skipped counts matching sessions skipped for AI pagination. The bridge slices older host responses lacking this field. */
export interface SearchResult { query: string; sessions: SearchSession[]; truncated: boolean; tookMs: number; skipped?: number }
/** In-session search includes requests outside the visible window and returns matching request IDs oldest first. */
/** truncated indicates a prefix-only search due to the remote phone time budget. */
export interface FindResult { query: string; sessionId: string; turnIds: string[]; truncated?: boolean }

/** AI in-session match. where identifies the matched field (delivery for delegation or child results prefixed to the request). delivery flags requests carrying those results. */
export interface FindItem {
  turnId: string;
  where: Array<SearchWhere | 'delivery'>;
  /** delegations and children show leading entries only. delegationCount and childCount give totals. Children are limited to retained recent results. */
  delivery?: { chars: number; delegationCount: number; childCount: number; delegations: Array<{ id: string; name: string }>; children: Array<{ id: string; title: string }> };
}
export interface FindDetailResult { query: string; sessionId: string; items: FindItem[]; truncated?: boolean }
