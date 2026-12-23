// Result types for Git settings requests.

/** git-settings-check result excluding raw output and URLs. */
export interface GitSettingsCheck {
  host: string;
  /** hostkey indicates an unknown SSH host key on this computer. hostkey-changed indicates a mismatch. */
  result: 'ok' | 'auth' | 'hostkey' | 'hostkey-changed' | 'network' | 'missing' | 'timeout' | 'error';
  transport: 'https' | 'ssh';
  /** Registered project used for the check. */
  project: string;
  /** SSH user and port only for hostkey or hostkey-changed. Omit the full URL and path. */
  ssh?: { user: string; port?: number };
  checkedAt: number;
}
/** git-settings-install result. */
export interface GitSettingsInstall {
  tool: 'git' | 'gh';
  plan: { kind: 'dialog'; /** Already installed, so no installation dialog appeared. */ installed?: boolean } | { kind: 'terminal'; command: string } | { kind: 'page'; url: string };
}
/** git-settings-ssh-key result. A null file indicates no public key. */
export type GitSettingsSshKey = { file: string; key: string } | { file: null };
/** read-git-settings host entry. Determine service by hostname and gh login host status. */
export interface GitSettingsHost {
  host: string;
  service: 'github' | 'github-enterprise' | 'gitlab' | 'bitbucket' | 'azure' | 'other';
  /** Registered projects using this remote host. */
  projects: number;
  /** plaintext flags gh token storage in plaintext configuration outside the keyring. Exclude token and path. */
  gh?: { accounts: Array<{ user: string; active: boolean; source: 'gh' | 'env'; plaintext?: boolean }>; state: 'ok' | 'login' | 'error' };
  /** GitHub hosts only. gh indicates a global gh credential helper. backup indicates restorable prior settings. Exclude raw values. */
  credential?: { gh: boolean; backup: boolean };
}
/** Global commit author and effective repository author when a folder is supplied. */
export interface GitSettingsAuthor {
  global: { name?: string; email?: string };
  project?: { folder: string; name?: string; email?: string; localName?: boolean; localEmail?: boolean };
}
/** read-git-settings omits credentials, tokens and key fingerprints. part limits fields to local (git, https, ssh, author) or services (hosts, gh). */
export interface GitSettings {
  git?: { found: boolean; version?: string; path?: string };
  https?: { helper: 'osxkeychain' | 'manager' | 'libsecret' | 'store' | 'cache' | 'wincred' | 'none' | 'other'; plaintext: boolean };
  ssh?: { agent: 'keys' | 'empty' | 'none' | 'unknown'; keys?: number };
  author?: GitSettingsAuthor;
  hosts?: GitSettingsHost[];
  gh?: { found: boolean; version?: string; old?: boolean };
  checkedAt: number;
}
