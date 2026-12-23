import { app } from 'electron';

// Hide test runs only in development or on packaged Macs whose app name differs from 'Lair' (the production secure store name set by app.setName in main.ts).
// Windows and Linux packages can use a separate secure store even with the default name, so the name cannot identify test builds there.
// The test package suppresses activation and Dock visibility at launch via LSUIElement in Info.plist.

let cached: boolean | null = null;

export function testHidden(): boolean {
  if (cached === null) {
    cached = process.env.LAIR_NEXT_TEST_HIDDEN === '1' && (!app.isPackaged || (process.platform === 'darwin' && app.getName() !== 'Lair'));
  }
  return cached;
}
