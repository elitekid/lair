/** Main and backend share 'window:<page number>' for local window subscriptions to directory and file watches. IDs start at 1 and have up to 10 digits. */
export const PAGE_SUBSCRIBER = /^window:([1-9][0-9]{0,9})$/;
