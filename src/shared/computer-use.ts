// Messages for operating apps on this Mac. The backend sends computer-call and the desktop replies once with computer-result.
// Keep only types and shared constants here.

export type ComputerPermission = 'screen' | 'input';

export interface ComputerCall {
  kind: 'computer-call';
  callId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  /** App to work in, by its English file name. Opened behind the user's window before code runs. */
  app?: string;
  /** JavaScript for the helper. Without it only the window state is read. */
  code?: string;
  /** Only read the window: nothing is run, opened or brought forward. */
  observe?: boolean;
  /** The view an earlier result gave. Required for app or code once a result has given one. */
  view?: string;
}

/** Stop one call the engine withdrew. The request's end arrives as browser-cancel. */
export interface ComputerCancel { kind: 'computer-cancel'; callId: string }

export interface ComputerImage { type: string; data: string; scale: number }
export interface ComputerState { app: string; title: string; size: string; tree: string; image?: ComputerImage }

/**
 * ran: the program ended, with or without errors in log. stopped: the user pressed Stop.
 * permission: macOS permissions are still missing. ended: the request ended first.
 * discarded: not run, because it was written before what an earlier call of the request came to.
 */
export type ComputerOutcome = 'ran' | 'stopped' | 'permission' | 'ended' | 'failed' | 'discarded';

/** A helper of another build does not say this number when ready, and is not used. */
export const COMPUTER_HELPER_PROTOCOL = 2;
/**
 * Why a program was cut for good: the user took over, the app it worked in is gone, its time ran out,
 * or an input was sent and it is not known whether it arrived.
 */
export type ComputerHalt = 'user' | 'target' | 'limit' | 'uncertain';
/** Starts the message of a native error for input that was sent but not confirmed. It must not be sent again. */
export const COMPUTER_UNCONFIRMED = 'unconfirmed: ';

export interface ComputerResult {
  kind: 'computer-result';
  callId: string;
  outcome: ComputerOutcome;
  log?: string;
  /** Message the program passed to done(). */
  done?: string;
  /** The programs only talked, so the helper ended the work. The last words the program said. */
  unfinished?: string;
  state?: ComputerState;
  missing?: ComputerPermission[];
  error?: string;
  /** System language of this Mac, used by menus and system buttons. */
  systemLanguage?: string;
  /** Given with the state after a look was needed again. The next call with app or code must pass it. */
  view?: string;
  /** Whether the last input arrived is not known: nothing more is written in this request. */
  closed?: boolean;
}

/** How long a call waits for the user to turn on macOS permissions. */
export const COMPUTER_PERMISSION_WAIT_MS = 120_000;

/** lair: Lair's computer tool. engine: leave the engine's own behavior as is. off: no computer use. */
export const COMPUTER_USE_CHOICES = ['lair', 'engine', 'off'] as const;
export type ComputerUseChoice = typeof COMPUTER_USE_CHOICES[number];
export const COMPUTER_USE_ENGINES = ['claude', 'codex', 'agy', 'grok'] as const;
export type ComputerUseEngine = typeof COMPUTER_USE_ENGINES[number];
/** Stored per engine. A missing engine follows COMPUTER_USE_DEFAULTS. */
export type ComputerUseChoices = Partial<Record<ComputerUseEngine, ComputerUseChoice>>;
/** Sent to screens. lair: Lair's tool exists on this computer. choices: what each engine resolves to. */
export interface ComputerUseView { lair: boolean; choices: Record<ComputerUseEngine, ComputerUseChoice> }

/** Default per OS and engine. Set 'lair' only for a combination that passed acceptance. */
export const COMPUTER_USE_DEFAULTS: Readonly<Record<string, Readonly<Record<ComputerUseEngine, ComputerUseChoice>>>> = {
  darwin: { claude: 'engine', codex: 'engine', agy: 'engine', grok: 'engine' },
  win32: { claude: 'engine', codex: 'engine', agy: 'engine', grok: 'engine' },
  linux: { claude: 'engine', codex: 'engine', agy: 'engine', grok: 'engine' },
};
