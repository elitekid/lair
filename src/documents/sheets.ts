import { Unreadable, docText } from './context';
import { zipUncompressedTotal } from './zip';

export function csvName(name: string): string {
  return (name.split(/[\\/]/).pop() ?? name).replace(/\.[^.]+$/, '') || '표';
}

export function unreadableTable(bytes: Buffer, zipLimit: number, detail?: string): never {
  const unzipped = zipUncompressedTotal(bytes);
  if (unzipped === null) throw new Unreadable('파일이 손상됐거나 XLSX 형식이 아니야', docText('wireDocs.error.xlsxCorrupt'));
  if (unzipped > zipLimit) throw new Unreadable('압축을 풀면 300 MiB 를 넘어서 읽지 않았어', docText('wireDocs.error.zipTooLarge'));
  // No detail: a part failed its CRC-32 or XML check, or there is no workbook.
  if (!detail) throw new Unreadable('파일이 손상됐거나 XLSX 형식이 아니야', docText('wireDocs.error.xlsxCorrupt'));
  throw new Unreadable(`XLSX 를 열지 못했어: ${detail}`, docText('wireDocs.error.xlsxOpenFailed', { detail }));
}
