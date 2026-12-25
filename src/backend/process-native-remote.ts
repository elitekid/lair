export interface RemoteNative {
  /** UTF-16 ranges for key type, base64, id and each name token. -1 ends a row. */
  parseAuthorizedKeyLines(text: string): number[];
  /** One [start, end) UTF-16 range per removed line, including its separator. */
  removeAuthorizedKeyLines(text: string, deviceId: string): number[];
  /** Reads one ssh config file. Host, user and port token, each ending in a line break. */
  sshConfigFile(path: string): Promise<string>;
}

export const REMOTE_NATIVE: readonly (keyof RemoteNative)[] = [
  'parseAuthorizedKeyLines', 'removeAuthorizedKeyLines', 'sshConfigFile',
];
