// Localize field names in generic argument rows (field and value) on AI app action approval cards.
// Map argument names to Korean and English wireWork.appActionCard.arg.<name> keys in src/shared/i18n/wire-work.ts.
// Reuse matching wireWork.appActionCard.label.* keys. Callers display the raw name for unmapped arguments.
const LABEL = 'wireWork.appActionCard.label.';
const ARG = 'wireWork.appActionCard.arg.';

/** Names reusing existing label keys. */
const REUSED: Readonly<Record<string, string>> = {
  sessionId: `${LABEL}conversation`,
  sessionIds: `${LABEL}conversation`,
  chat: `${LABEL}conversation`,
  turnId: `${LABEL}turn`,
  attachmentId: `${LABEL}attachmentId`,
  captureId: `${LABEL}captureId`,
  delegationId: `${LABEL}delegationId`,
  folder: `${LABEL}folder`,
  version: `${LABEL}version`,
  versionId: `${LABEL}version`,
  noteId: `${LABEL}noteId`,
};

/** Names using new wireWork.appActionCard.arg.<name> keys. */
const OWN: readonly string[] = [
  'turnLimit', 'known', 'recordScope', 'path', 'engine', 'account', 'action', 'code', 'name', 'provider', 'accountId', 'models', 'needsKey',
  'setting', 'prefix', 'suffix', 'generation', 'baseUrl', 'replacement', 'step', 'later', 'route', 'projectPath', 'model', 'effort',
  'effortStrict', 'folderId', 'terminal', 'mode', 'speed', 'place', 'web', 'memoryOff', 'temporary', 'projectId', 'isolation',
  'parentSessionId', 'parentBy', 'sourceRoot', 'command', 'hash', 'worktreeId', 'cwd', 'after', 'attemptId', 'method', 'message', 'expectHead',
  'viewed', 'discard', 'deleteBranch', 'expect', 'applyTurnId', 'opId', 'apply', 'requestId', 'planHash', 'overwrite', 'results', 'atTurnId', 'branchKind',
  'startOp', 'input', 'whole', 'from', 'signal', 'expectFrom', 'title', 'pinned', 'text', 'attachmentIds', 'draftRevision',
  'preparedRequestId', 'budgetSize', 'omitMissingFolders', 'thumb', 'itemId', 'through', 'stop', 's', 'c', 'excerpt', 'target',
  'view', 'expectSource', 'off', 'enabled', 'value', 'os', 'percent', 'tokens', 'limit', 'recovery', 'by', 'remoteDevice', 'stageId', 'paths', 'targets',
  'id', 'body', 'query', 'boardId', 'cardId', 'cardIds', 'fromBoardId', 'toBoardId', 'offset', 'forAi', 'compactionId', 'part', 'attentionKind',
  'waiting', 'scheduleId', 'filter', 'expectedRevision', 'deviceId', 'hostName', 'on', 'accelerator', 'record', 'forRecord', 'destination',
  'uploads', 'sections', 'tabId', 'key', 'groupId', 'move', 'rule', 'filterId', 'color', 'tagId', 'items', 'trust', 'broad', 'folders',
  'sourceId', 'expiryDays', 'mask', 'confirmRaw', 'draftId', 'source', 'site', 'email', 'listId', 'language', 'fingerprint',
  'engines', 'scope', 'sourceFolder', 'documents', 'afterTurnId', 'askId', 'sendNext', 'acceptCommandConsent', 'shellScripts', 'policy',
  'fromSessionId', 'proposalId', 'answers', 'skip', 'providers', 'clientRequestId', 'task', 'role', 'timeoutMinutes', 'continue', 'decision',
  'approvalId', 'skipConflicts', 'steerId', 'jobId', 'batchId', 'schedule', 'eventKey', 'note', 'server', 'tool', 'defaultPolicy', 'url',
  'change', 'keys', 'includeGlobal', 'refresh', 'dryRun', 'planId', 'rect', 'strip', 'displayId', 'windowId', 'kind', 'consent', 'approval',
  'fromMs', 'toMs', 'count', 'cards', 'root', 'turnIds', 'targetSessionId', 'clear', 'host', 'op', 'user', 'undo', 'number', 'base', 'draft',
  'runId', 'search', 'seen', 'clientId', 'anchor', 'head', 'changes', 'threadId', 'confirmSensitive', 'expiresAt', 'rev', 'to', 'restoreOp',
  'clipId', 'included', 'origin', 'risk', 'budgetId', 'choice', 'size', 'allowId', 'requestIds', 'thread', 'targetAccount', 'toAccount',
  'summarizer', 'summarizerAccount', 'conversationId', 'rowId', 'app', 'commonEngines', 'rows', 'undoOf', 'folderIds', 'expectedContentHash',
  'remember', 'allowFor', 'handoff', 'raiseToFull', 'content', 'limits', 'serverId', 'changeMarks', 'tokenUsage', 'emptyPaneOpen', 'topic', 'files', 'passphrase',
  'deviceName', 'current', 'next', 'open', 'urlOffset', 'forward', 'collapsed', 'who', 'ids', 'range', 'large', 'index', 'permission', 'hold',
  'height', 'reset', 'button', 'tabKey', 'direction', 'caseSensitive', 'regexp', 'wholeWord', 'bufferRev', 'editorId', 'steps', 'viewerId', 'leader',
  'hidden', 'tab', 'tabKeys', 'line', 'pane', 'setKey', 'paneKey', 'axis', 'voice', 'rate', 'reader', 'voiceQuery', 'style', 'strength', 'folderKey', 'width', 'resetWidth',
  'expanded', 'cellId', 'sourcePane', 'targetPane', 'shell', 'terminalSessionId', 'press', 'enter', 'lines', 'theme', 'fontSize', 'itemKey',
  'file', 'states', 'activity', 'groupIds', 'oldText', 'newText', 'layout', 'sideBySide', 'context',
];

const ARG_LABEL_KEYS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(OWN.map(name => [name, `${ARG}${name}`])),
  ...REUSED,
};

/** Return the argument's wire key or undefined for the caller's raw-name fallback. */
export function argLabelKey(name: string): string | undefined {
  return Object.hasOwn(ARG_LABEL_KEYS, name) ? ARG_LABEL_KEYS[name] : undefined;
}
