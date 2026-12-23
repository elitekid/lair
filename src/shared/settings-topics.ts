// AI settings topics shared by onboarding and follow-up groups.

export interface SettingsTopic {
  id: string;
  /** Chip label key in settings-ai.ts. */
  labelKey: string;
  /** Initial topic request text key in settings-ai.ts. */
  textKey: string;
  /** propose ends on application and review ends when the review turn finishes. */
  kind: 'propose' | 'review';
  /** Only for assistant sessions linked to an original session. */
  sessionOnly?: true;
}

export const SETTINGS_TOPICS: readonly SettingsTopic[] = [
  { id: 'check', labelKey: 'settingsAi.start.check.label', textKey: 'settingsAi.start.check.text', kind: 'review' },
  { id: 'approval', labelKey: 'settingsAi.start.approval.label', textKey: 'settingsAi.start.approval.text', kind: 'propose' },
  { id: 'engine', labelKey: 'settingsAi.start.engine.label', textKey: 'settingsAi.start.engine.text', kind: 'propose' },
  { id: 'delegation', labelKey: 'settingsAi.start.delegation.label', textKey: 'settingsAi.start.delegation.text', kind: 'propose' },
  { id: 'comfort', labelKey: 'settingsAi.start.comfort.label', textKey: 'settingsAi.start.comfort.text', kind: 'propose' },
  { id: 'session', labelKey: 'settingsAi.start.session.label', textKey: 'settingsAi.start.session.text', kind: 'propose', sessionOnly: true },
];
