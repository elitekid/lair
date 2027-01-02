// Show a line below the toolbar when the chat engine lacks browser tools. Manual selection and capture work with every engine.
// paintEngineNote in browser-panel.ts selects the target chat, passes it here and renders the result.
import type { SessionView as Session } from '../shared/contracts.js';
import { engineIdOf } from './engine-label.js';
import { isAcpEngine } from '../logic/engines.js';
import { threadSlot } from '../logic/records.js';
import { t } from '../shared/i18n/browser.js';

/** Return guidance for the target session, or an empty string for no chat or an engine with browser tools. */
export function engineNoteText(session: Session | null | undefined): string {
  if (!session) return '';
  const engine = engineIdOf(session.engine);
  // Temporary chats and ACP engines receive no browser tools, matching appToolsFor in service.ts.
  if (session.temporary || isAcpEngine(engine)) return t('browser.panel.engineNoBrowser');
  if (engine === 'grok') return t('browser.panel.engineGrok');
  if (engine === 'codex') {
    const thread = session.engineThreads?.[threadSlot('codex', session.account)];
    if (thread?.threadId && !thread.browserTools) return t('browser.panel.engineCodexOld');
  }
  return '';
}
