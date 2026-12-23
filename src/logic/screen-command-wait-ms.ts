// Per-command response timeout shared by the main process (screen-command-wait.ts) and renderer (renderer/screen-commands.ts).
import { SCREEN_COMMAND_VIDEO_WAIT_MS, SCREEN_COMMAND_WAIT_MS, type ScreenCommandCall } from '../shared/app-action-wire.js';

/** Extend the timeout only for window background videos (theme-background with video media and assetId). Connected windows download and save the entire file from the host. */
export function screenCommandWaitMs(call: Pick<ScreenCommandCall, 'command' | 'args'>): number {
  return call.command === 'theme-background' && call.args?.media === 'video' && typeof call.args.assetId === 'string' && call.args.assetId
    ? SCREEN_COMMAND_VIDEO_WAIT_MS : SCREEN_COMMAND_WAIT_MS;
}
