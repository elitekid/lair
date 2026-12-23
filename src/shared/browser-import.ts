// Browser login import types. Keep decisions and UI copy elsewhere.

export type BrowserImportFamily = 'chromium' | 'firefox';

/** Paths stay in the main process. id names the profile folder within the browser. */
export interface BrowserImportProfile { id: string; name: string; logins: boolean; cookies: boolean }

export interface BrowserImportBrowser { id: string; family: BrowserImportFamily; label: string; profiles: BrowserImportProfile[] }

export interface BrowserImportSources {
  browsers: BrowserImportBrowser[];
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  /** Target storage for one project or all projects. */
  target: 'project' | 'shared';
}

export type BrowserImportSource = { kind: 'browser'; browserId: string; profileId: string } | { kind: 'file'; token: string };

export interface BrowserImportInput {
  source: BrowserImportSource;
  passwords: boolean;
  cookies: boolean;
  conflict: 'skip' | 'overwrite';
  /** Firefox Primary Password for this request only. Never persist or log it. */
  primaryPassword?: string;
}

/** Reason for stopping the entire import or only passwords or cookies. */
export type BrowserImportError =
  | 'busy' | 'unsupported-window' | 'switching'
  | 'not-found' | 'bad-file'
  | 'primary-required' | 'primary-wrong'
  | 'keystore-denied' | 'keystore-tool-missing'
  | 'browser-running' | 'unsupported'
  | 'no-keyring' | 'vault-broken' | 'save-failed' | 'failed';

/** Reason for skipping an individual item. */
export type BrowserImportSkip =
  | 'unsupported-origin' | 'no-password' | 'too-long' | 'full'
  | 'undecryptable' | 'abe' | 'unknown-format'
  | 'partitioned' | 'container' | 'rejected' | 'bad-otp';

export type BrowserImportSkips = Partial<Record<BrowserImportSkip, number>>;

export interface BrowserImportPasswordResult {
  requested: boolean; error?: BrowserImportError; read: number;
  added: number; updated: number; /** Skipped an existing site and username pair. */ kept: number;
  skipped: BrowserImportSkips;
}

export interface BrowserImportCookieResult {
  requested: boolean; error?: BrowserImportError; read: number; added: number; skipped: BrowserImportSkips;
}

export interface BrowserImportResult {
  status: 'done' | 'cancelled' | 'failed';
  /** Only when the entire import stopped. */
  error?: BrowserImportError;
  passwords: BrowserImportPasswordResult;
  cookies: BrowserImportCookieResult;
}

export type BrowserImportPhase = 'preparing' | 'keys' | 'reading-passwords' | 'reading-cookies' | 'saving-passwords' | 'saving-cookies';

export interface BrowserImportProgress { phase: BrowserImportPhase; read: number; saved: number }

export interface BrowserImportPicked { token: string; fileName: string }

/** Local window bridge. Web, phone and connected windows hide the button because they lack these methods. */
export interface BrowserImportBridge {
  importSources(projectKey: string): Promise<BrowserImportSources>;
  importPick(projectKey: string): Promise<BrowserImportPicked | null>;
  importStart(projectKey: string, input: BrowserImportInput): Promise<BrowserImportResult>;
  /** Cancel the current operation and discard the selected file token. */
  importCancel(): Promise<void>;
  /** Permanently delete the selected source file and return true on deletion. */
  importDeleteFile(token: string): Promise<boolean>;
  onImportProgress(listener: (progress: BrowserImportProgress) => void): () => void;
}
