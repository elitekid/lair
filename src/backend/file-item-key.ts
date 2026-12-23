/** File library record key. Separate components with control characters to prevent collisions. */
export const fileItemKey = (...parts: string[]): string => parts.join('\u0001');
