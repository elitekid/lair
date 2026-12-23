// Messages for extracting frames from a video card interval.
// The runner sends clip-frames-call and main returns clip-frames-result. Keep only types and shared constants here.

/** Frame limit per call shared by backend request splitting and desktop validation. */
export const CLIP_FRAMES_MAX = 8;

/** Extracted frame timestamp in milliseconds and absolute JPEG path. */
export interface ClipFrameShot { ms: number; path: string }

/** Open the video in a hidden window and write frame-<ms>.jpg to outDir for each entry in times (ms). */
export interface ClipFramesCall { kind: 'clip-frames-call'; callId: string; url: string; times: number[]; outDir: string; /** Backend wait deadline in epoch milliseconds. Create no windows or files after this time. */ deadline: number }

/** Extraction result. On failure, error contains a human-readable reason. */
export interface ClipFramesResult { kind: 'clip-frames-result'; callId: string; ok: boolean; frames?: ClipFrameShot[]; error?: string }
