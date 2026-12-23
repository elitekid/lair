// Right panels follow the production Lair #file-panel, #settings-panel and #file-library-panel structure.
// Preserve the new app's existing rules for file previews, saving copies and app workspace settings.
// Add the result information row above the viewer and follow-up requests missing from the production UI.

import { wireViewerSplit, wireViewerContent, wireViewerControls, wireViewerEscape } from './panels/viewer.js';
import { wireEditorWatch, wireReturnWatch } from './panels/project-editor.js';
import { wireSettingsControls, wireSettingsOpen, wireSettingsWorkspace, wireSettingsNotify } from './panels/settings.js';
import { wireUpdateStart, wireUpdateRemote, wireUpdateAbout } from './panels/update.js';

export { viewerTabCount, viewerBlocking, openOverViewer, type PreviewContext, type TextMeta, setTextMeta, sourceBoth, quietOpen, openQuietly, targetKey, closeViewerTab, stepViewerTab, type ViewerTabInfo, viewerTabInfo, shownViewerInfo, closeViewerTabByKey, closeViewerTabsAround, attachViewerTabByKey, textPanelCurrent, toolPanelCurrent, setPanel, showBrowserPanel, openPreview, openDocument, openProjectFile, beginToolTab, continueGitTab, type ViewerMemo, closeTemporaryTabs, viewerMemo, restoreViewer, saveShownFileCopy, fileRefMenuGroup, saveFileCopyOf, saveGeneratedImage, askWithGeneratedImage, generatedGroup, generatedKey, exportBusy, renderPanels, previewOpen, gitToolFolder, closePreview, closePanels } from './panels/viewer.js';
export { addReturnRecheck, repaintPathMark, lockProjectTabs, retargetProjectTabs, closeProjectTabsUnder, recheckProjectFiles } from './panels/project-editor.js';
export { handoffSummary, openHandoff, tokenLabel, compactionSummary, openCompaction, beginTextPanel, showTextPanel, rulesSummary, openRules, unsavedRuleFiles, hasRuleDraft, dropRuleDraft, unsavedUnder, type EditSpec, openEditable, openAppInstructions, type TextListPage, showTextList, repaintTextList, focusListSpot, leaveTextDetail, textScreen, type TextRowMenu, setTextRowMenu, textRowMenuGroups } from './panels/text-panels.js';
export { openInstructions, mountMemory, unmountMemory, memoryEditing, memorySaving, setMemoryDestination } from './panels/text-panels.js';
export { newChatMemoryOff, newChatWeb, afterLeavingSettings, onSettingsPageVisibility, onSettingsShown, onSettingsClose, openSettings, settingsPageNow, settingsPageVisible, registerSettingsDraft, restartForWorkspace } from './panels/settings.js';
export { resumeHostUpdatePoll } from './panels/update.js';

export function wirePanels() {
  wireUpdateStart();
  wireViewerSplit();
  wireUpdateRemote();
  wireEditorWatch();
  wireReturnWatch();
  wireViewerContent();
  wireSettingsControls();
  wireViewerControls();
  wireSettingsOpen();
  wireUpdateAbout();
  wireSettingsWorkspace();
  wireViewerEscape();
  wireSettingsNotify();
}
