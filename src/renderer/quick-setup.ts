import { t } from '../shared/i18n/quick-setup.js';
import { toast } from './modals.js';
import { leaveSettings } from './settings-view.js';
import { acceptPane, acceptSnapshot, app, openSession, scheduleRender } from './state.js';

// Open the conversation specified by the response through the existing path.
let opening = false;
export async function openSettingsAssistant(fromSessionId?: string): Promise<void> {
  if (opening || app.backendUnavailable) return;
  opening = true;
  try {
    const value = await window.lair.request({ kind: 'open-settings-assistant', ...(fromSessionId ? { fromSessionId } : {}) });
    if (!value.session) throw new Error('Missing settings assistant session');
    if (!await leaveSettings()) return;
    // Apply global changes against the previous snapshot first so openSession sees the new conversation list.
    acceptSnapshot(value);
    const pane = openSession(value.session.id, undefined, 'human');
    acceptPane(pane, value);
  } catch {
    toast(t('quickSetup.openError'), 5000);
  } finally { opening = false; scheduleRender(); }
}
