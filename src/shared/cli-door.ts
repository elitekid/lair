/**
 * Protocol between the lair terminal command and the local app endpoint.
 * Shared by src/cli/lair.ts and src/desktop. Keep only types, constants and data here.
 */

/** Endpoint record and request protocol version. On mismatch the CLI exits with code 4 without modifying or relaunching the app. */
export const CLI_DOOR_PROTOCOL = 1;
/** Endpoint record under the data directory (Unix 0600 owned by the current user, directory 0700). */
export const CLI_DOOR_RECORD_PATH = 'private/cli-door.json';
/**
 * Default data directory name under appData for new installations when arguments, environment overrides and legacy records are absent.
 * resolveDataDirectory in src/desktop/single-instance.ts and defaultDataDir in src/cli/lair.ts use the same precedence.
 */
export const CLI_DEFAULT_DATA_DIR_NAME = 'Lair';
/** Retain the legacy default directory without migration if it contains CLI_DATA_DATABASE_FILE. */
export const CLI_LEGACY_DATA_DIR_NAME = 'Lair Next Development';
/** Data filename identifying an existing legacy installation. */
export const CLI_DATA_DATABASE_FILE = 'lair.sqlite';
/** CLI launch argument. If the app cannot acquire the lock, exit without handoff. */
export const CLI_START_FLAG = '--lair-cli-start';
export const CLI_DATA_DIR_FLAG = '--data-dir';
/** Data directory environment variable shared with the app. */
export const CLI_DATA_DIR_ENV = 'LAIR_NEXT_DATA_DIR';

export const CLI_OPS = ['open', 'new', 'send', 'status', 'list'] as const;
export type CliOp = (typeof CLI_OPS)[number];

/** Chat ID rule shared by the CLI and app endpoint. */
export const CLI_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** lair:// link marker. Windows passes this argument on link launches. Registration prepends CLI_LINK_REGISTER_ARGS. */
export const CLI_LINK_FLAG = '--lair-link';
export const CLI_LINK_REGISTER_ARGS = [CLI_LINK_FLAG, '--'] as const;

/** Stable failure codes used by both CLI and app independently of message text. */
export const CLI_FAILURE_CODES = [
  'bad-request', 'unauthorized', 'protocol', 'unknown-op', 'not-found', 'folder',
  'busy', 'closing', 'timeout', 'cancelled', 'refused', 'internal',
] as const;
export type CliFailureCode = (typeof CLI_FAILURE_CODES)[number];

/** CLI exit codes. */
export const CLI_EXIT = {
  ok: 0,
  /** Internal and similar errors. */
  failure: 1,
  usage: 2,
  /** App launch failed or the connection timed out. */
  unreachable: 3,
  /** App refusal. */
  refused: 4,
  /** User cancellation. */
  cancelled: 5,
  /** Wait timed out. */
  timeout: 6,
  /** Disconnected after sending. Never retry. */
  unknown: 7,
} as const;
export type CliExitCode = (typeof CLI_EXIT)[keyof typeof CLI_EXIT];

/** Map app failure codes to CLI exit codes. */
export const CLI_FAILURE_EXIT: Readonly<Record<CliFailureCode, CliExitCode>> = {
  'bad-request': CLI_EXIT.refused,
  unauthorized: CLI_EXIT.refused,
  protocol: CLI_EXIT.refused,
  'unknown-op': CLI_EXIT.refused,
  'not-found': CLI_EXIT.refused,
  folder: CLI_EXIT.refused,
  busy: CLI_EXIT.failure,
  closing: CLI_EXIT.failure,
  timeout: CLI_EXIT.timeout,
  cancelled: CLI_EXIT.cancelled,
  /** UI could not accept prefill. */
  refused: CLI_EXIT.refused,
  internal: CLI_EXIT.failure,
};

/** CLI-only failures and exit codes. These appear as code in JSON output and never in app responses. */
export const CLI_LOCAL_FAILURE_EXIT = {
  usage: CLI_EXIT.usage,
  unreachable: CLI_EXIT.unreachable,
  permission: CLI_EXIT.failure,
  /** Invalid endpoint record ownership, permissions or format. */
  record: CLI_EXIT.refused,
  /** Connected app uses a different data directory than selected. */
  'data-dir': CLI_EXIT.refused,
  /** Oversized or unparseable reply. */
  response: CLI_EXIT.failure,
  lost: CLI_EXIT.unknown,
} as const satisfies Record<string, CliExitCode>;
export type CliLocalFailureCode = keyof typeof CLI_LOCAL_FAILURE_EXIT;

/** Request or response line byte limit. Disconnect on overflow. */
export const CLI_LINE_MAX_BYTES = 64 * 1024;
/** Standard input character limit sized to fit a 64 KB protocol line. */
export const CLI_TEXT_MAX_CHARS = 60_000;
/** Maximum wait for user submission. The app expires tickets on the same schedule. */
export const CLI_WAIT_LIMIT_MS = 10 * 60 * 1000;
/** Extra connection time for waiting operations so the app's expiry response arrives first. */
export const CLI_WAIT_SLACK_MS = 15_000;
/** Maximum wait for UI acknowledgment of prefill. */
export const CLI_PREPARE_ACK_MS = 15_000;
/** Connection timeout for non-waiting operations. */
export const CLI_QUICK_LIMIT_MS = 30_000;
/** Timeout and polling interval for endpoint discovery and connection after app launch. */
export const CLI_LAUNCH_WAIT_MS = 30_000;
export const CLI_POLL_INTERVAL_MS = 200;
export const CLI_LIST_DEFAULT_LIMIT = 20;
export const CLI_LIST_MAX_LIMIT = 200;

/** Contents of private/cli-door.json under the data directory. */
export interface CliDoorRecord {
  protocol: typeof CLI_DOOR_PROTOCOL;
  /** Unix socket path or Windows pipe name. */
  address: string;
  /** 32 random bytes encoded as hex. */
  token: string;
  nonce: string;
  pid: number;
  build: string;
  /** Real path of the app's data directory. */
  dataDir: string;
}

/** Chat row shared by list and status. */
export interface CliSessionLine {
  id: string;
  title: string;
  folder: string;
  engine: string;
  model: string;
  status: string;
  updatedAt: string;
}

export interface CliArgsByOp {
  open: { folder?: string };
  new: { text: string; folder?: string; engine?: string; model?: string; wait: boolean };
  /** session accepts a chat ID or lair://session/<id>. */
  send: { session: string; text: string; wait: boolean };
  status: Record<string, never>;
  list: { limit: number };
}

export interface CliResultByOp {
  open: { prepared: boolean };
  /** With wait, return sent after user submission. Otherwise return prepared. */
  new: { status: 'sent'; sessionId: string; turnId: string } | { status: 'prepared'; held?: true };
  send: { status: 'sent'; sessionId: string; turnId: string } | { status: 'prepared'; held?: true };
  status: { counts: { running: number; queued: number; asking: number; approvals: number; delegating: number }; sessions: CliSessionLine[] };
  list: { sessions: CliSessionLine[] };
}

/** Input for the cli-overview backend query (src/backend/requests/cli.ts). limit is an integer from 1 to CLI_LIST_MAX_LIMIT and defaults to CLI_LIST_DEFAULT_LIMIT. */
export interface CliOverviewRequest { kind: 'cli-overview'; limit?: number }
/** busy includes chats with running, queued, asking, approvals or delegating activity. list uses all sessions and status uses CliOverview.busySessions. */
export interface CliOverviewLine extends CliSessionLine { busy: boolean }
/**
 * cli-overview supplies both status and list results. counts covers all chats regardless of limit.
 * busy includes pending approvals. Select busySessions before applying limit, sorted by descending updatedAt and capped at CLI_LIST_MAX_LIMIT.
 */
export interface CliOverview { counts: CliResultByOp['status']['counts']; sessions: CliOverviewLine[]; busySessions: CliOverviewLine[] }

/** One newline-terminated JSON request per connection. */
export type CliRequest = { [Op in CliOp]: { protocol: typeof CLI_DOOR_PROTOCOL; token: string; op: Op; args: CliArgsByOp[Op] } }[CliOp];

/** Single-line reply. Success includes the real path of the app's data directory. */
export type CliResponse<Op extends CliOp = CliOp> =
  | { ok: true; dataDir: string; result: CliResultByOp[Op] }
  | { ok: false; code: CliFailureCode; message?: string };
