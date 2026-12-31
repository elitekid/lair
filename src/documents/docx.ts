import type { readWord } from './native';
import { Unreadable, addNote, docText, type Draft, type ExtractContext } from './context';
import { zipUncompressedTotal } from './zip';

export function wordDraft(bytes: Buffer, packed: ReturnType<typeof readWord>, ctx: ExtractContext): Draft {
  if (!packed || typeof packed === 'string') {
    const unzipped = zipUncompressedTotal(bytes);
    if (unzipped === null) throw new Unreadable('파일이 손상됐거나 DOCX 형식이 아니야', docText('wireDocs.error.docxCorrupt'));
    if (unzipped > ctx.limits.zipBytes) throw new Unreadable('압축을 풀면 300 MiB 를 넘어서 읽지 않았어', docText('wireDocs.error.zipTooLarge'));
    // No detail: a part failed its CRC-32 or XML check, or there is no main document.
    if (!packed) throw new Unreadable('파일이 손상됐거나 DOCX 형식이 아니야', docText('wireDocs.error.docxCorrupt'));
    throw new Unreadable(`DOCX 를 열지 못했어: ${packed}`, docText('wireDocs.error.docxOpenFailed', { detail: packed }));
  }
  const images = packed.images;
  const draft: Draft = { packed, chunks: [], locKind: 'block', notes: [], missing: [], blocks: packed.blocks };
  if (images) addNote(draft, `박힌 그림 ${images}개 속 글은 읽지 않았어`, docText('wireDocs.note.docxImages', { count: images }));
  return draft;
}
