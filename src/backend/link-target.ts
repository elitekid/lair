/** Git records a link target with slashes; Windows reports it with backslashes. */
export const gitLinkTarget = (target: string): string => process.platform === 'win32' ? target.replaceAll('\\', '/') : target;
