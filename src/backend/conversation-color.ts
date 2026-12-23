// Conversation color checks shared by input validation, store reads and approval cards.
import { CONVERSATION_COLORS, CONVERSATION_HEX_PATTERN, CONVERSATION_LEGACY_COLORS, type ConversationColor } from '../shared/conversation-color';

const PRESETS: readonly unknown[] = CONVERSATION_COLORS;
const LEGACY: readonly unknown[] = CONVERSATION_LEGACY_COLORS;

/** Accept any of the 16 presets, legacy colors or lowercase #rrggbb. Normalize uppercase hex with normalizeConversationColor first. */
export function isConversationColor(value: unknown): value is ConversationColor {
  return typeof value === 'string' && (PRESETS.includes(value) || LEGACY.includes(value) || CONVERSATION_HEX_PATTERN.test(value));
}

/** Preserve presets and legacy colors, lowercase hex and return undefined for anything else. */
export function normalizeConversationColor(value: unknown): ConversationColor | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : value;
  return isConversationColor(lower) ? lower : undefined;
}
