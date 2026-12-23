// Cache device information for one day. Invalidate on wake or detection of a new device during sampling.
export const HARDWARE_TTL_MS = 24 * 60 * 60 * 1_000;
