// Conversation color types and data only.
// Dark and light values use --conv-<id> in src/renderer/app.css. Default labels use sidebar.convColor.<id>. Store original custom #rrggbb values and derive theme variants in the UI.

/** Preset tag color IDs in palette order. */
export const CONVERSATION_COLORS = ['red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'sky', 'blue', 'indigo', 'violet', 'purple', 'pink', 'brown', 'gray'] as const;
export type ConversationPresetColor = typeof CONVERSATION_COLORS[number];

/** Preserve nine legacy IDs missing from the new 16-color palette and their CSS values for existing tags. Hide them in the palette. */
export const CONVERSATION_LEGACY_COLORS = ['sand', 'moss', 'slate', 'lavender', 'rose', 'stone', 'clay', 'olive', 'plum'] as const;
export type ConversationLegacyColor = typeof CONVERSATION_LEGACY_COLORS[number];

/** Store custom colors as lowercase #rrggbb. */
export const CONVERSATION_HEX_PATTERN = /^#[0-9a-f]{6}$/;

/** Default color for new tags. */
export const DEFAULT_CONVERSATION_COLOR: ConversationPresetColor = 'blue';

/** Tag color accepts a preset, legacy color or custom #rrggbb. */
export type ConversationColor = ConversationPresetColor | ConversationLegacyColor | `#${string}`;

/** Conversation tags follow the app settings tags array in menu order. Missing names use the color's localized default label. */
export interface ConversationTag { id: string; color: ConversationColor; name?: string }

/** Maximum tag name length after trimming whitespace. */
export const CONVERSATION_TAG_NAME_MAX = 24;

/** Maximum number of tags. */
export const CONVERSATION_TAG_MAX = 64;

/** Conversation color display mode for this UI. The first is the default. Changes preserve assigned colors. */
export const CONVERSATION_COLOR_STYLES = ['header', 'background', 'accent', 'gradient'] as const;
export type ConversationColorStyle = typeof CONVERSATION_COLOR_STYLES[number];

/** Background color intensity defaults to medium. */
export const CONVERSATION_COLOR_STRENGTHS = ['mild', 'medium', 'strong'] as const;
export type ConversationColorStrength = typeof CONVERSATION_COLOR_STRENGTHS[number];
export const DEFAULT_CONVERSATION_COLOR_STRENGTH: ConversationColorStrength = 'medium';
