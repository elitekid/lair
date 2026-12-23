import { BROWSER_GIVE_BACK_IDLE_MS, type BrowserGiveBackAuto } from '../../shared/browser-wait';

// Return manual control to AI automatically after inactivity.
// Keep one timer per tab object in a WeakMap. Inject only required fields and functions without Electron or tab dependencies.

/** Notify only when the deadline extends by at least this much, even during continuous input. */
const PUBLISH_STEP_MS = 5_000;

/** Tab fields accessed when starting the timer. */
interface StartTab {
  closed: boolean;
  info: { giveBackAt?: number };
}

/** Tab fields accessed on input and stop. */
interface InputTab {
  info: { giveBackAt?: number };
}

interface GiveBackDeps<T extends StartTab> {
  /** Notify a change to tab metadata (giveBackAt). */
  changed(tab: T): void;
  /** On idle expiry, return control through the same path as the panel. */
  giveBack(tab: T, auto: BrowserGiveBackAuto): void;
}

interface Clock {
  timer: ReturnType<typeof setTimeout>;
  /** Time of last manual input or timer start. */
  last: number;
  /** Whether a press, wheel, key or text event occurred. Pointer movement alone does not count. */
  touched: boolean;
  /** Timer callback capturing the initial tab and deps. */
  fire(): void;
  /** Initial deps.changed callback for deadline extensions after input. */
  changed(): void;
}

const clocks = new WeakMap<object, Clock>();

/** Replace the timer when manual control starts. touched starts true for takeover and false for handoff. */
export function startGiveBack<T extends StartTab>(tab: T, touched: boolean, deps: GiveBackDeps<T>): void {
  stopGiveBack(tab);
  const last = Date.now();
  tab.info.giveBackAt = last + BROWSER_GIVE_BACK_IDLE_MS;
  const clock: Clock = { timer: setTimeout(() => clock.fire(), BROWSER_GIVE_BACK_IDLE_MS), last, touched, fire: () => undefined, changed: () => deps.changed(tab) };
  clock.fire = (): void => {
    // Ignore cleared or replaced timers.
    if (clocks.get(tab) !== clock) return;
    if (tab.closed) { stopGiveBack(tab); return; }
    const due = clock.last + BROWSER_GIVE_BACK_IDLE_MS;
    const left = due - Date.now();
    if (left > 0) {
      // Input arrived meanwhile. Schedule another timer for the remaining interval.
      clock.timer = setTimeout(() => clock.fire(), left);
      if (tab.info.giveBackAt !== due) { tab.info.giveBackAt = due; deps.changed(tab); }
      return;
    }
    const auto: BrowserGiveBackAuto = clock.touched ? 'idle' : 'untouched';
    stopGiveBack(tab);
    deps.giveBack(tab, auto);
  };
  clocks.set(tab, clock);
}

/** During manual control record the last input time without restarting the timer. Mark touched when touch is set. */
export function noteGiveBackInput(tab: InputTab, touch: boolean): void {
  const clock = clocks.get(tab);
  if (!clock) return;
  clock.last = Date.now();
  if (touch) clock.touched = true;
  const due = clock.last + BROWSER_GIVE_BACK_IDLE_MS;
  if (tab.info.giveBackAt !== undefined && due - tab.info.giveBackAt >= PUBLISH_STEP_MS) {
    tab.info.giveBackAt = due;
    clock.changed();
  }
}

/** On return, clear the timer and remaining time indicator. Repeated calls are safe. */
export function stopGiveBack(tab: InputTab): void {
  const clock = clocks.get(tab);
  if (clock) { clearTimeout(clock.timer); clocks.delete(tab); }
  delete tab.info.giveBackAt;
}
