// Packages contain archives such as resources/default_app.asar. Electron's node:fs treats them as virtual directories, disrupting scans and cleanup.
// Use original-fs for unpacked packages in Electron and node:fs elsewhere, including Node tests.
import * as nodeFs from 'node:fs';

export const realFs: typeof nodeFs = process.versions.electron ? (require('original-fs') as typeof nodeFs) : nodeFs;
