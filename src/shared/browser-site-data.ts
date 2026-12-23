/** Data types that can be cleared for the current tab's origin. */
export const SITE_DATA_KINDS = ['cookies', 'storage', 'cache'] as const;
export type SiteDataKind = (typeof SITE_DATA_KINDS)[number];
