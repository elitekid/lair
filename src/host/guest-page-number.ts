/**
 * Guest windows send page numbers as request origins and watch subscription IDs.
 * Both request-gate.ts and remote-channels/files.ts require positive integers within the signed 32-bit range.
 */
export const GUEST_PAGE_NUMBER_MAX = 2_147_483_647;

/** Return a valid guest page number or undefined to treat it as absent. */
export const guestPageNumberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= GUEST_PAGE_NUMBER_MAX ? value : undefined;
