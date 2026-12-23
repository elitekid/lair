// Types and limits for turn evidence (Evidence*, Web* and TurnEvidence).
import type { DocKindView, DocLocView } from './session-run';
import type { WireText, WireTexts } from './i18n/wire';

/** Site restrictions apply to searches and opens (enforced), search results alone (search-only), or neither (none). */
export type WebSiteControl = 'enforced' | 'search-only' | 'none';

/** Evidence record limits. */
export const EVIDENCE_LIMITS = { sources: 64, items: 400, cited: 30, unknown: 30, skipped: 16, excerpt: 400, bytes: 64 * 1024 } as const;

/** A source included in a turn. Reuse n within a conversation only for the same source and extraction version. */
export interface EvidenceSource {
  n: number;
  name: string;
  kind: DocKindView;
  /** request covers current or earlier attachments. project covers project sources. */
  origin: 'request' | 'project';
  /** Attachment ID for request, project and source IDs for project. */
  attachmentId?: string;
  projectId?: string;
  sourceId?: string;
  /** Source version computed as the SHA-256 of the bytes read (64 hex digits). */
  sourceVersion: string;
  /** Extraction version (64 hex digits). Chunk numbers are local to this version. */
  version: string;
  /** Include the full source or search results. */
  mode: 'full' | 'search';
  /** Included and total chunk counts for this version. */
  included: number;
  total: number;
  /** Human-readable omitted ranges, e.g. "Pages 41–300 omitted". */
  omitted: string[];
  /** Display keys aligned with omitted, with null for missing keys. Fall back to original text if lengths differ. */
  omittedI18n?: WireTexts;
  /** Status notes such as reasons for partial reads, low confidence or skipped embedded images. */
  notes: string[];
  /** Display keys for notes, following the same rules as omittedI18n. */
  notesI18n?: WireTexts;
}

/** Included chunk without its text. */
export interface EvidenceItem { s: number; c: number; loc: DocLocView; chars: number }

/** A citation recorded in this turn or an earlier turn of the same conversation. If present, turnId identifies that earlier record. */
export interface EvidenceCite {
  s: number; c: number; loc: DocLocView; excerpt?: string; turnId?: string;
  /** Zero-based character offset within the chunk and first excerpt line number for line-based locations. */
  excerptAt?: { offset: number; line?: number };
}

/** Unnumbered source excluded because it is still loading, unreadable, unsupported, etc. */
export interface EvidenceSkipped { name: string; origin: 'request' | 'project'; reason: string; /** Display key for reason. Fall back to reason when absent. */ reasonI18n?: WireText }

/** Web evidence limits. Drop entries with oversized URLs without truncating them. bytes covers all web evidence. */
export const WEB_EVIDENCE_LIMITS = { searches: 20, sources: 60, cited: 30, url: 2048, title: 200, snippet: 200, query: 300, error: 200, bytes: 32 * 1024, sites: 10 } as const;

/** An engine-reported search or open operation. Index i starts at 1 per turn. */
export interface WebSearchRecord { i: number; q: string; status: 'ok' | 'empty' | 'failed' | 'unknown'; error?: string }

/** Web source from engine records. Merge URLs with matching keys. from lists the search indices i that returned this URL. */
export interface WebSourceRecord {
  n: number; url: string; host: string; title?: string; snippet?: string; from: number[];
  open?: 'ok' | 'failed' | 'unknown'; code?: number; error?: string;
  /** Up to two redirect URLs reported by the engine. */
  alias?: string[];
  /** The source host falls outside the site scope. */
  outOfScope?: true;
}

/** Match result for a URL in the reply. Without ref.turnId, the source number belongs to this turn. */
export interface WebCite {
  url: string;
  state: 'opened' | 'listed' | 'open-failed' | 'open-unknown' | 'same-host' | 'trimmed' | 'unknown';
  ref?: { turnId?: string; n: number };
  /** The host falls outside the site scope of the cited turn. */
  outOfScope?: true;
}

export interface WebEvidence {
  policy: { off?: true; sites?: string[]; control: WebSiteControl };
  searches: WebSearchRecord[];
  sources: WebSourceRecord[];
  cited: WebCite[];
  dropped?: { searches?: number; sources?: number; cited?: number };
}

export interface TurnEvidence {
  /** Web search evidence may exist without document evidence, in which case sources is empty. */
  web?: WebEvidence;
  sources: EvidenceSource[];
  items: EvidenceItem[];
  /** Valid, recorded citations in order of first appearance, up to EVIDENCE_LIMITS.cited. */
  cited: EvidenceCite[];
  /** Well-formed citations such as "S9-1" absent from all records and thus unverified. */
  unknown: string[];
  /** Citations dropped over the limit. */
  citedDropped?: number;
  /** Chunks dropped over the items limit. */
  itemsDropped?: number;
  /** Trailing sources dropped to fit the overall 64 KiB evidence limit. */
  sourcesDropped?: number;
  skipped?: EvidenceSkipped[];
  /** Character budget. When known is false, an unknown context limit prompted a conservative estimate. */
  budget?: { chars: number; known: boolean; note: string; /** Display key for note. */ noteI18n?: WireText };
}
