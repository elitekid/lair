// Register dictation safeguards separately to avoid circular imports from question, async-question and notepad-panel into dictation.ts.
// dictation-anywhere.ts provides one floating microphone for all fields. Store only each field's key and begin callback here.
export type DictationField = HTMLInputElement | HTMLTextAreaElement;
/** Holding longer than this threshold stops dictation on release (push to talk). Shared by dictation.ts and dictation-anywhere.ts. */
export const HOLD_MS = 400;
export interface FieldMicOptions {
  /** Stable field key across rerenders. */
  key: string;
  /** Called when listening starts. A returned function yielding false means closed. Null prevents starting now. If omitted, treat attached fields as open. */
  begin?: () => (() => boolean) | null;
}
export interface FieldMicEntry { field: DictationField; options: FieldMicOptions }

/** Exclude opted-out fields, terminals, code editors, remote screen inputs and browser panel key relays from dictation. */
const BLOCKED = '[data-dictation="off"], .xterm, .cm-editor, .lair-screen-stage, .lair-screen-ime, #browser-panel, .browser-window-shell';
const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i;
const TEXT_TYPES = new Set(['text', 'search']);

/** Return an eligible text field or null. Apply identical rules at start and immediately before insertion. */
export function dictationTargetOf(node: EventTarget | null): DictationField | null {
  if (!(node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement)) return null;
  if (node.disabled || node.readOnly) return null;
  if (node instanceof HTMLInputElement) {
    const type = node.getAttribute('type');
    if (type !== null && type !== '' && !TEXT_TYPES.has(type.toLowerCase())) return null;
  }
  const autocomplete = node.getAttribute('autocomplete');
  if (autocomplete && SECRET_AUTOCOMPLETE.test(autocomplete)) return null;
  return node.closest(BLOCKED) ? null : node;
}

/** Map fields to registered safeguards for the lifetime of each field. */
const fields = new WeakMap<DictationField, FieldMicOptions>();
let autoSeq = 0;

/** Register a key and begin guard. Recording can follow a replacement element with the same key after rerender. */
export function registerDictationField(field: DictationField, options: FieldMicOptions): void {
  field.dataset.dictationKey = options.key;
  fields.set(field, options);
}

/** Pair used to start recording. Generate keys for unregistered fields and treat them as open while attached to the document. */
export function dictationFieldEntry(field: DictationField): FieldMicEntry {
  let options = fields.get(field);
  if (!options) {
    options = { key: `auto:${++autoSeq}` };
    registerDictationField(field, options);
  }
  return { field, options };
}
