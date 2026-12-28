import { processes } from '../../backend/process-native';
import type { AuthorizedKeyEntry, SshKeyType } from '../../remote/ssh-route';

// An empty file is common and costs more to send across than to answer.
export function parseAuthorizedKeyLines(text: string): AuthorizedKeyEntry[] {
  if (!text) return [];
  const rows = processes().parseAuthorizedKeyLines(text);
  const entries: AuthorizedKeyEntry[] = [];
  for (let i = 0; i < rows.length; i++) {
    const keyType = text.slice(rows[i], rows[i + 1]) as SshKeyType;
    const fingerprintInput = text.slice(rows[i + 2], rows[i + 3]);
    const id = text.slice(rows[i + 4], rows[i + 5]);
    i += 6;
    let name = '';
    for (; rows[i] >= 0; i += 2) {
      if (name) name += ' ';
      name += text.slice(rows[i], rows[i + 1]);
    }
    entries.push({ id, name, keyType, fingerprintInput });
  }
  return entries;
}

export function removeAuthorizedKeyLines(text: string, deviceId: string): { text: string; removed: number } {
  if (!text || typeof deviceId !== 'string') return { text, removed: 0 };
  const ranges = processes().removeAuthorizedKeyLines(text, deviceId);
  if (!ranges.length) return { text, removed: 0 };
  let kept = '';
  let start = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    kept += text.slice(start, ranges[i]);
    start = ranges[i + 1];
  }
  return { text: kept + text.slice(start), removed: ranges.length / 2 };
}
