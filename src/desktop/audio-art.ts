import { requireAssets } from './assets-native';

// Embedded artwork from MP3 ID3, MP4 covr and FLAC picture blocks. native/assets/preview_file.pruv
// checks and reads the file on a worker thread. The sandboxed renderer resizes and crops.

interface ArtSource { path: string; size: number; modified: string }

/** Return a cover data URL for backend-verified audio or null if missing or unreadable. */
export async function audioArt(source: ArtSource): Promise<string | null> {
  const assets = requireAssets();
  try { return await assets.audioArt(new assets.PruvCancel(), source.path, source.size, source.modified) || null; }
  catch { return null; }
}
