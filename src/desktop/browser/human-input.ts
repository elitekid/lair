import { noteGiveBackInput } from './give-back';
import { HUMAN_BASIS_MS, type HumanBasis } from './page-menu';

// Treat webContents input-event signals from outside the app as human intervention.
// preview-browser.ts owns tab state. Inject only needed fields and functions without tab or Electron window dependencies.

/** Tab fields accessed here. */
export interface HumanInputTab {
  dispatching: number;
  humanGen: number;
  doc: number;
  typedDoc: number | null;
  remoteLease: unknown;
  closed: boolean;
  human: unknown;
  run: unknown;
  humanRight: HumanBasis | null;
  info: { takeover?: unknown; giveBackAt?: number };
}

/** Time of the latest local or remote press by a person, per tab. */
const pressedAt = new WeakMap<object, number>();
const pressedFar = new WeakSet<object>();
/** remote marks a press sent from a phone, the web or another computer. */
export const noteHumanPress = (tab: object, remote: boolean): void => {
  pressedAt.set(tab, Date.now());
  if (remote) pressedFar.add(tab); else pressedFar.delete(tab);
};
export const lastPressRemote = (tab: object): boolean => pressedFar.has(tab);
export const lastHumanPress = (tab: object): number => pressedAt.get(tab) ?? 0;

export interface HumanInputDeps<T extends HumanInputTab> {
  /** Suppress duplicate manual input accounting for input-event during remote dispatch. */
  remoteSending(tab: T): boolean;
  glowOff(tab: T): void;
  agentUses(tab: T): boolean;
  raiseUserTurn(tab: T): void;
  /** Start takeover on an AI-controlled tab or throw. */
  startTakeover(tab: T): Promise<void>;
  /** Notify the user and log automatic takeover failure. */
  takeoverFailed(tab: T, error: unknown): void;
  /** Is the tab visible to a local user? */
  seen(tab: T): boolean;
  /** Window hosting the tab view. */
  host(tab: T): { isDestroyed(): boolean; isFocused(): boolean; webContents: { focus(): void } };
}

export interface HumanInput<T extends HumanInputTab> {
  /** Tab webContents input-event. */
  input(tab: T, input: Electron.InputEvent): void;
  /** Tab webContents focus. */
  focus(tab: T): void;
  /** Run first in before-input-event. Block stray keys on invisible tabs and return true. */
  strayKey(tab: T, event: { preventDefault(): void }, input: Electron.Input): boolean;
}

/** External mouse or key presses immediately take over AI tabs. dispatching excludes AI input and remoteInput in remote-view.ts takes over before remote delivery. */
export function createHumanInput<T extends HumanInputTab>(deps: HumanInputDeps<T>): HumanInput<T> {
  // Input to an invisible parked tab without a remote lease indicates leaked keyboard focus.
  const stray = (tab: T): boolean => !tab.remoteLease && !deps.seen(tab);
  // Return hidden tab focus to the main window only while focused to avoid raising it on macOS and Linux.
  const returnFocus = (tab: T): void => {
    if (tab.closed || !stray(tab)) return;
    const win = deps.host(tab);
    if (!win.isDestroyed() && win.isFocused()) win.webContents.focus();
  };
  const strayKey = (tab: T, event: { preventDefault(): void }, input: Electron.Input): boolean => {
    if (tab.dispatching > 0 || (input.type !== 'keyDown' && input.type !== 'rawKeyDown') || tab.closed || !stray(tab)) return false;
    // Prevent typing or shortcuts such as reload from reaching hidden pages.
    event.preventDefault();
    returnFocus(tab);
    return true;
  };
  const humanInput = (tab: T, input: Electron.InputEvent): void => {
    if (tab.dispatching > 0) return;
    // Exclude hidden tab input from return timers, intervention generations and takeover.
    if (stray(tab)) return;
    const type = input.type;
    if (type === 'mouseDown' || type === 'rawKeyDown' || type === 'keyDown') noteHumanPress(tab, deps.remoteSending(tab));
    // Reset the automatic return timer during manual control. remoteInput in remote-view.ts counts remote input separately.
    // Ignore pointer motion alone to match remote views that omit movement without a press.
    if (type === 'mouseDown' || type === 'mouseUp' || type === 'mouseWheel' || type === 'rawKeyDown' || type === 'keyDown' || type === 'char') {
      noteGiveBackInput(tab, type === 'mouseDown' || type === 'mouseWheel' || type === 'rawKeyDown' || type === 'keyDown' || type === 'char');
    }
    // Advance the intervention generation on external press, release, wheel or key input to invalidate stale approvals and chip images.
    // Movement, entry and exit leave the page unchanged. Passing over a page while awaiting approval should preserve it.
    if (!deps.remoteSending(tab) && (type === 'mouseDown' || type === 'mouseUp' || type === 'mouseWheel' || type === 'rawKeyDown' || type === 'keyDown' || type === 'char')) tab.humanGen++;
    // Refresh right-click evidence after press and release advance the generation. Track menu-key evidence with each key event within 1 second.
    if (!tab.remoteLease) {
      if ((type === 'mouseDown' || type === 'mouseUp') && (input as Electron.MouseInputEvent).button === 'right') tab.humanRight = { kind: 'mouse', doc: tab.doc, humanGen: tab.humanGen, at: Date.now() };
      else if (tab.humanRight?.kind === 'key' && Date.now() - tab.humanRight.at <= HUMAN_BASIS_MS && (type === 'rawKeyDown' || type === 'keyDown' || type === 'char' || type === 'keyUp')) tab.humanRight.humanGen = tab.humanGen;
    }
    if (type === 'keyDown' || type === 'char') tab.typedDoc = tab.doc;
    if (type === 'mouseWheel' || type === 'rawKeyDown' || type === 'keyDown' || type === 'char') deps.glowOff(tab);
    if (tab.human || tab.info.takeover || !(deps.agentUses(tab) || tab.run)) return;
    if (type === 'mouseDown' || type === 'mouseUp' || type === 'mouseWheel' || type === 'rawKeyDown' || type === 'keyDown' || type === 'char') {
      deps.raiseUserTurn(tab);
      // Only mouse and key presses trigger takeover. Deliver the initial press to the page and interrupt running AI actions.
      // remoteInput takes over before dispatch in remote-view.ts to keep press evidence current.
      if ((type === 'mouseDown' || type === 'rawKeyDown' || type === 'keyDown') && deps.agentUses(tab) && !deps.remoteSending(tab)) deps.startTakeover(tab).catch(error => deps.takeoverFailed(tab, error));
      // Include the generation increment from starting manual control because the same input caused it.
      if (tab.humanRight && tab.humanRight.doc === tab.doc && Date.now() - tab.humanRight.at <= HUMAN_BASIS_MS) tab.humanRight.humanGen = tab.humanGen;
    }
  };
  return { input: humanInput, focus: returnFocus, strayKey };
}
