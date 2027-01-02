// Central approval rules at request start. Reading only in-memory fields keeps checks cheap across the whole list.
import type { Session } from '../shared/contracts';
import type { ApprovalMode } from '../shared/core-types';
import { storeNative } from './store-native';

/**
 * Resolve approval mode in order, starting with settings assistant conversations (ask), then the user's conversation override (approvalOverride),
 * app settings and finally full.
 * An override covers the entire conversation, including automatic follow-ups.
 * Ignore the legacy approval field stored on conversations.
 */
export function effectiveApproval(session: Pick<Session, 'settingsAssistant' | 'approvalOverride'>, settingApproval: ApprovalMode | undefined): ApprovalMode {
  // The assistant always asks regardless of engine mode.
  if (session.settingsAssistant) return 'ask';
  return session.approvalOverride ?? settingApproval ?? 'full';
}

/**
 * Whether approval cards are skipped. App action consent covers full access and workspace mode, not 'ask'.
 * The app fixes the settings assistant to ask, so consent still covers it.
 */
export function autoApproves(session: Pick<Session, 'settingsAssistant'>, mode: ApprovalMode | undefined, consented: boolean): boolean {
  return storeNative<{ apAuto(full: boolean, consented: boolean, workspace: boolean, assistant: boolean): boolean }>()
    .apAuto(mode === 'full', consented, mode === 'workspace', Boolean(session.settingsAssistant));
}
