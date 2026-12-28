// Delimiters and headings for follow-up suggestions and task reports at the end of replies.
// Shared by instructions in src/logic/app-instructions.ts and src/shared/engine-text.ts and extraction in src/logic/reply-blocks.ts.
import type { AgentReport } from './contracts';

export const NEXT_DELIM = '<<<LAIR_NEXT>>>';
export const REPORT_DELIM = '<<<LAIR_REPORT>>>';

/** Memory candidate block. Backend memory-context.ts parses candidate lines. */
export const MEMORY_DELIM = '<<<LAIR_MEMORY>>>';

/** Report headings by instruction language for engine-text.ts, handoff.ts and child results. Parsing accepts all languages including legacy Korean headings. */
export const REPORT_HEADINGS: Readonly<Record<'ko' | 'en', Readonly<Record<keyof AgentReport, string>>>> = {
  ko: { verified: '확인함', remaining: '남은 일' },
  en: { verified: 'Verified', remaining: 'Remaining' },
};

/** Headings no longer requested. Older replies and conversations started with earlier instructions still write them; the parser drops those lines. */
export const RETIRED_REPORT_HEADINGS: readonly string[] = ['확인 못 함', 'Not verified'];
