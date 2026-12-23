// Preserve the folder naming behavior from service.ts.

/** Normalize legacy folder names to sessionFolderName rules in src/backend/inputs/app-request.ts (no control characters, 60-character limit). Return an empty string for an empty result. */
export function importedFolderName(value: string): string {
  let name = '';
  for (const character of value.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim()) {
    if (name.length + character.length > 60) break;
    name += character;
  }
  return name.trim();
}
