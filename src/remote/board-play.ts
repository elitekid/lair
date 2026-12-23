import { randomBytes } from 'node:crypto';
import type { DevicePermission } from './shared';

/**
 * Short-lived capture board playback URL tokens (board-media-play) let the phone player fetch one video without a device key.
 * Keep tokens in memory and expire them on lookup without timers. The caller (runtime.ts) checks the device and registry.
 */
export interface BoardPlayToken {
  deviceId: string;
  keyHash: string;
  permission: DevicePermission;
  registryEpoch: number;
  cardId: string;
  version: number;
  variant: string;
  issuedAt: number;
  expiresAt: number;
}

export const BOARD_PLAY_MS = 10 * 60_000;
/** Each use extends expiry by BOARD_PLAY_MS, capped at this duration from issuance. */
export const BOARD_PLAY_MAX_MS = 2 * 60 * 60_000;
export const BOARD_PLAY_PER_DEVICE = 16;
export const BOARD_PLAY_TOTAL = 512;

const tokens = new Map<string, BoardPlayToken>();

/** Issue a token, evicting the oldest by issue time to enforce per-device and global limits. */
export function issueBoardPlay(input: Omit<BoardPlayToken, 'issuedAt' | 'expiresAt'>, now = Date.now()): { token: string; expiresAt: number } {
  const token = randomBytes(24).toString('base64url');
  const expiresAt = now + BOARD_PLAY_MS;
  tokens.set(token, { ...input, issuedAt: now, expiresAt });
  let own = 0;
  for (const item of tokens.values()) if (item.deviceId === input.deviceId) own += 1;
  for (const [id, item] of tokens) {
    if (own <= BOARD_PLAY_PER_DEVICE) break;
    if (item.deviceId !== input.deviceId) continue;
    tokens.delete(id);
    own -= 1;
  }
  while (tokens.size > BOARD_PLAY_TOTAL) {
    const first = tokens.keys().next().value;
    if (first === undefined) break;
    tokens.delete(first);
  }
  return { token, expiresAt };
}

/** Look up a token, treating expired tokens as missing and sweeping all expired entries. */
export function findBoardPlay(token: string, now = Date.now()): BoardPlayToken | undefined {
  for (const [id, item] of tokens) if (item.expiresAt <= now) tokens.delete(id);
  return tokens.get(token);
}

/** Extend expiry on use, up to BOARD_PLAY_MAX_MS after issuance. */
export function touchBoardPlay(item: BoardPlayToken, now = Date.now()): void {
  item.expiresAt = Math.min(now + BOARD_PLAY_MS, item.issuedAt + BOARD_PLAY_MAX_MS);
}

export function deleteBoardPlay(token: string): void {
  tokens.delete(token);
}

/** Clear all tokens for a device when its permissions change. */
export function deleteBoardPlayDevice(deviceId: string): void {
  for (const [id, item] of tokens) if (item.deviceId === deviceId) tokens.delete(id);
}
