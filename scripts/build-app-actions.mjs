// At build time, use the TypeScript compiler (a dev dependency) to read request input types from the contracts.
// Write each channel.kind name, parameter schema and first sentence to dist/backend/app-actions.json. The app only reads it.
// Sort by name and omit timestamps and absolute paths for reproducible output.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONTRACTS = 'src/shared/contracts.ts';
const OUTPUT = 'dist/backend/app-actions.json';

const COVERAGE = 'src/shared/app-action-coverage.ts';
const DESCRIPTIONS_FILE = 'src/backend/app-action-descriptions.ts';
const ENGLISH_FILE = 'src/backend/app-action-english.ts';
const ARGS_ENGLISH_FILE = 'src/backend/app-action-args-english.ts';
const KOREAN_FILE = 'src/backend/app-action-korean.ts';
const NAME_FILES = ['small', 'changes', 'request', 'screen'].map(name => `src/shared/i18n/app-action-names/${name}.ts`).concat('src/shared/i18n/app-actions.ts');

// [channel, type name, source file (defaults to contracts.ts)].
// Include explicitly listed files as program roots.
const SOURCES = [
  ['request', 'AppRequest'],
  ['request', 'TransferAppAction', 'src/shared/requests/transfer.ts'],
  ['request', 'SettingsAppAction', 'src/shared/requests/settings-compare.ts'],
  ['changes', 'ChangesAction'], ['changes', 'GithubAction', 'src/shared/github-types.ts'], ['changes', 'FileVersionAction'],
  ['project-files', 'ProjectFilesAction', 'src/shared/project-files-types.ts'],
  ['common-memory', 'CommonMemoryAction', 'src/shared/common-memory-types.ts'],
  ['memory', 'MemoryAction', 'src/shared/rules-types.ts'],
  ['common-rules', 'CommonRulesAction', 'src/shared/rules-types.ts'],
  ['project-rules', 'ProjectRulesAction', 'src/shared/rules-types.ts'],
  ['notes', 'NoteAppAction', 'src/shared/requests/note-actions.ts'],
  ['boards', 'BoardAppAction', 'src/shared/requests/board-actions.ts'],
  ['history', 'HistoryAppAction', 'src/shared/requests/history-actions.ts'],
  ['app', 'AppSettingAppAction', 'src/shared/requests/app-setting-actions.ts'],
];

// Map each channel to [channel table name, source file] and cross-check against IPC_AI.
const CHANNEL_TABLES = {
  notes: ['NOTE_CHANNELS', 'src/shared/requests/notes.ts'],
  boards: ['BOARD_CHANNELS', 'src/shared/requests/boards.ts'],
  history: ['HISTORY_CHANNELS', 'src/shared/requests/history-actions.ts'],
  app: ['APP_SETTING_CHANNELS', 'src/shared/requests/app-setting-actions.ts'],
};

// Hide top-level gateway and origin fields from the model. Also exclude fields marked for gateway or phone requests only.
// Only the main process can set forAi on AI requests to paginate results.
const HIDDEN_FIELDS = new Set(['accountAuto', 'by', 'byDevice', 'remote', 'remoteDevice', 'actor', 'preparedRequestId', 'draftRevision',
  'noElicitation', 'effortStrict', 'tempVisible', 'budgetMs', 'forAi', 'budgetSize',
  'omitMissingFolders', 'liveOnly']);
// Contract fields carrying this JSDoc tag are filled by the request gateway and stay hidden from the model.
const GATEWAY_TAG = 'gatewayOnly';

// Renderer bridge methods outside the request union must match LairBridge parameter names and order or the build fails.
// Only src/host/app-action-bridge.ts reads optional aiOnly arguments. Skip them in signature and required-field checks.
const STR = { type: 'string' };
const STR_LIST = { type: 'array', items: { type: 'string' } };
// Only 'local' selects this computer. Other values identify a registered host by ID or name.
const COMPUTER_ARG = { type: 'string', description: '다른 컴퓨터(history.list-computers 의 computer 값이나 등록 이름). 생략하면 이 컴퓨터' };
const OFFSET_ARG = { type: 'number', description: '이어 읽을 위치. 앞 결과의 nextOffset 을 넘긴다. 생략하면 처음부터' };
const BRIDGE = [
  { method: 'attachFolderFiles', params: { sessionId: STR, root: STR, paths: STR_LIST } },
  { method: 'attachText', params: { sessionId: STR, name: STR, text: STR } },
  { method: 'attachWorkspaceFiles', params: { sessionId: STR, paths: STR_LIST } },
  { method: 'searchSessions', params: { query: STR }, aiOnly: { computer: COMPUTER_ARG, offset: OFFSET_ARG } },
  // Use activityOffset and activityId to page through activity for a single entry in turnIds.
  { method: 'sessionTurns', params: { sessionId: STR, turnIds: STR_LIST }, aiOnly: { computer: COMPUTER_ARG, offset: OFFSET_ARG, part: { type: 'string', enum: ['prompt', 'answer'], description: '요청 하나의 요청 글(prompt)·답(answer)을 글로 읽는다(turnIds 하나); 이어 읽기는 nextOffset 을 offset 에 넣는다' }, activityOffset: { type: 'number', description: '활동 줄 목록 위치(처음 0); 이 목록의 nextOffset 은 여기에 넣는다(긴 title·detail 은 길이만 온다)' }, activityId: { ...STR, description: '활동 줄 하나의 title·detail·imagePath 를 글로 읽는다; 이어 읽기는 nextOffset 을 offset 에 넣는다' } } },
];
// List readable top-level fields from backend snapshot(), excluding update markers and deltas. Add new Snapshot fields here.
const SNAPSHOT_PARTS = [
  'about', 'answerLanguage', 'appActionsEnabled', 'appInstructions', 'approvalConsented', 'archived', 'attention', 'autoCompact', 'autoCompactTokens',
  'budgetUnit', 'claudeUserMcp', 'commonMemoryEdges', 'commonMemoryStamp', 'computerUse', 'delegation', 'directDelegations', 'documents', 'draft', 'engine',
  'engineEnabled', 'engineLogins', 'engineUpdates', 'engines', 'firstRun', 'folderRoot', 'folderStatus', 'folders', 'handoffPlan',
  'localProviders', 'mcp', 'newChatDefault', 'notifications', 'olderTurns', 'outputFolderOff', 'outputRoot', 'projectFilters', 'projectGroups',
  'projects', 'recordScope', 'recovery', 'releaseNotes', 'rulesStamp', 'scheduleZone', 'schedules', 'session', 'sessionLockReason', 'sessionRelocatable',
  'sessionRun', 'sessions', 'steerable', 'storage', 'subSessionRunning', 'tags', 'usage', 'viewOptions',
  'workspace', 'worktreeRoot', 'worktrees',
];
// Keep optional AI arguments outside the request union to preserve the remote fingerprint. The main bridge reads and strips them.
const AI_ONLY_PARAMS = {
  'request.send': { computer: COMPUTER_ARG },
  // For targeted state reads, item selects a list entry. For a single entry or a non-list field, offset counts characters.
  'request.snapshot': { part: { type: 'string', enum: SNAPSHOT_PARTS }, item: { type: 'number' }, offset: OFFSET_ARG },
  // Add a board selector here because the command to open the capture board in commands.ts takes no arguments.
  'screen.board': { boardId: { type: 'string', maxLength: 200 } },
};

const MAX_DEPTH = 4;
const LOOSE_NOTE = '형식은 실행 때 검사';
const SESSION_NOTE = '생략하면 이 요청의 대화';

const sameSchema = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function normalizeEnum(schema) {
  if (schema.type === 'boolean' && schema.enum.includes(true) && schema.enum.includes(false)) return { type: 'boolean' };
  return schema;
}

// Combine literals of one type into an enum, prefer the full type (e.g. string) when present, and use anyOf for alternatives.
function combine(schemas) {
  const unique = [];
  for (const schema of schemas) if (!unique.some(item => sameSchema(item, schema))) unique.push(schema);
  const plain = new Set(unique.filter(s => Object.keys(s).length === 1 && typeof s.type === 'string').map(s => s.type));
  const kept = unique.filter(s => !(Array.isArray(s.enum) && plain.has(s.type)));
  if (kept.length === 1) return kept[0];
  const literal = kept.every(s => typeof s.type === 'string' && Array.isArray(s.enum) && Object.keys(s).length === 2);
  if (literal && new Set(kept.map(s => s.type)).size === 1) return normalizeEnum({ type: kept[0].type, enum: [...new Set(kept.flatMap(s => s.enum))] });
  return { anyOf: kept };
}

function withNull(schema) {
  if (typeof schema.type === 'string' && !schema.anyOf) {
    return { ...schema, type: [schema.type, 'null'], ...(schema.enum ? { enum: [...schema.enum, null] } : {}) };
  }
  return { anyOf: [schema, { type: 'null' }] };
}

function createConverter(ts, checker, anchor) {
  const F = ts.TypeFlags;
  const propType = prop => checker.getTypeOfSymbolAtLocation(prop, prop.valueDeclaration ?? anchor);

  function toSchema(type, depth, stack, ctx) {
    const loose = () => { ctx.loose = true; return {}; };
    const flags = type.flags;
    if (flags & (F.Any | F.Unknown)) return loose();
    if (flags & F.Boolean) return { type: 'boolean' };
    if (flags & F.BooleanLiteral) return { type: 'boolean', enum: [checker.typeToString(type) === 'true'] };
    if (type.isStringLiteral()) return { type: 'string', enum: [type.value] };
    if (type.isNumberLiteral()) return { type: 'number', enum: [type.value] };
    if (flags & (F.String | F.TemplateLiteral)) return { type: 'string' };
    if (flags & F.Number) return { type: 'number' };
    if (flags & F.Null) return { type: 'null' };
    if (flags & (F.Undefined | F.Void | F.Never)) return {};
    if (type.isUnion()) {
      const parts = type.types.filter(part => !(part.flags & F.Undefined));
      const nullable = parts.some(part => part.flags & F.Null);
      const rest = parts.filter(part => !(part.flags & F.Null));
      if (!rest.length) return { type: 'null' };
      const schema = combine(rest.map(part => toSchema(part, depth, stack, ctx)));
      return nullable ? withNull(schema) : schema;
    }
    if (flags & (F.Object | F.Intersection)) {
      if (flags & F.Object && type.objectFlags & ts.ObjectFlags.Reference) {
        const name = type.target?.symbol?.name ?? type.symbol?.name;
        if (name === 'Array' || name === 'ReadonlyArray') {
          const [item] = checker.getTypeArguments(type);
          return { type: 'array', items: item ? toSchema(item, depth + 1, stack, ctx) : loose() };
        }
        if (type.target && type.target.objectFlags & ts.ObjectFlags.Tuple) return { type: 'array', items: loose() };
      }
      if (type.getCallSignatures().length) return loose();
      if (depth > MAX_DEPTH || stack.includes(type)) return loose();
      const props = checker.getPropertiesOfType(type);
      const index = checker.getIndexInfoOfType(type, ts.IndexKind.String);
      const next = [...stack, type];
      if (!props.length) return index ? { type: 'object', additionalProperties: toSchema(index.type, depth + 1, next, ctx) } : { type: 'object' };
      const properties = {};
      const required = [];
      for (const prop of props) {
        const name = prop.getName();
        const schema = toSchema(propType(prop), depth + 1, next, ctx);
        properties[name] = schema;
        if (!(prop.flags & ts.SymbolFlags.Optional)) required.push(name);
      }
      return { type: 'object', properties, ...(required.length ? { required } : {}) };
    }
    return loose();
  }

  return { toSchema, propType };
}

const positionOf = declaration => (declaration ? [declaration.getSourceFile().fileName, declaration.pos] : ['', 0]);
const compareDeclaration = (a, b) => {
  const [fileA, posA] = positionOf(a);
  const [fileB, posB] = positionOf(b);
  return fileA < fileB ? -1 : fileA > fileB ? 1 : posA - posB;
};

// Each union member yields one variant. Multiple kind literals produce multiple kinds.
function collectVariants(ts, checker, converter, type, anchor) {
  const members = type.isUnion() ? type.types : [type];
  const variants = [];
  for (const member of members) {
    if (!(member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) continue;
    const kindSymbol = checker.getPropertyOfType(member, 'kind');
    if (!kindSymbol) continue;
    const kindType = converter.propType(kindSymbol);
    const kinds = kindType.isStringLiteral() ? [kindType.value] : kindType.isUnion() ? kindType.types.filter(t => t.isStringLiteral()).map(t => t.value) : [];
    if (!kinds.length) continue;
    const declaration = member.symbol?.declarations?.[0];
    const properties = [];
    for (const prop of checker.getPropertiesOfType(member)) {
      const name = prop.getName();
      if (name === 'kind') continue;
      if (HIDDEN_FIELDS.has(name) || prop.getJsDocTags(checker).some(tag => tag.name === GATEWAY_TAG)) continue;
      const ctx = { loose: false };
      const schema = converter.toSchema(converter.propType(prop), 1, [], ctx);
      properties.push({ name, schema, optional: Boolean(prop.flags & ts.SymbolFlags.Optional), loose: ctx.loose });
    }
    variants.push({ kinds: [...new Set(kinds)], declaration, properties });
  }
  return variants;
}

function buildEntry(channel, kind, variants) {
  const ordered = [...variants].sort((a, b) => compareDeclaration(a.declaration, b.declaration));
  const merged = new Map();
  for (const variant of ordered) {
    for (const prop of variant.properties) {
      const item = merged.get(prop.name) ?? { schemas: [], loose: false };
      item.schemas.push(prop.schema);
      item.loose ||= prop.loose;
      merged.set(prop.name, item);
    }
  }
  const properties = {};
  for (const [name, item] of merged) properties[name] = combine(item.schemas);
  // Require only fields mandatory in every variant. sessionId is optional and defaults to the requesting session.
  const requiredSets = ordered.map(variant => new Set(variant.properties.filter(p => !p.optional).map(p => p.name)));
  const required = [...merged.keys()].filter(name => name !== 'sessionId' && requiredSets.every(set => set.has(name)));
  const params = { type: 'object', properties, ...(required.length ? { required } : {}) };
  if (ordered.length > 1) {
    const branches = [];
    for (const variant of ordered) {
      const when = {};
      const must = [];
      const may = [];
      for (const prop of variant.properties) {
        const schema = prop.schema;
        if (!prop.optional && schema.type === 'string' && Array.isArray(schema.enum) && schema.enum.length === 1) when[prop.name] = schema.enum[0];
        else if (prop.optional || prop.name === 'sessionId') may.push(prop.name);
        else must.push(prop.name);
      }
      const branch = { when, required: must, optional: may };
      if (!branches.some(item => sameSchema(item, branch))) branches.push(branch);
    }
    if (branches.length > 1) params.variants = branches;
  }
  return { name: `${channel}.${kind}`, channel, kind, params, loose: [...merged].filter(([, item]) => item.loose).map(([name]) => name) };
}

// Set the description on every schema node the path reaches through union branches, array items and map values ('*').
function describe(schema, path, text) {
  if (!path.length) return false;
  const [head, ...rest] = path;
  let found = false;
  const child = head === '*' ? schema.additionalProperties : schema.properties?.[head];
  if (child) {
    if (rest.length) found = describe(child, rest, text);
    else { child.description = text; found = true; }
  }
  for (const next of [...(schema.anyOf ?? []), ...(schema.items ? [schema.items] : [])]) found = describe(next, path, text) || found;
  return found;
}

// Add Korean descriptions from the data table and the fixed notes on top-level parameters.
// Fail on table entries naming an action or parameter path that no longer exists.
async function applyKorean(ts, entries) {
  const file = await parseFile(ts, KOREAN_FILE);
  const rows = literalValue(ts, tableInitializer(ts, file, 'APP_ACTION_KOREAN'));
  const problems = [];
  // Schema objects are shared between kinds of one variant, so give each entry its own copy before annotating.
  for (const entry of entries) entry.params = JSON.parse(JSON.stringify(entry.params));
  const byName = new Map(entries.map(entry => [entry.name, entry]));
  for (const [name, row] of Object.entries(rows)) {
    const entry = byName.get(name);
    if (!entry) { problems.push(name); continue; }
    if (row.doc) entry.doc = row.doc;
    for (const [path, text] of Object.entries(row.args ?? {})) {
      if (!describe(entry.params, path.split('.'), text)) problems.push(`${name} ${path}`);
    }
  }
  if (problems.length) throw new Error(`${KOREAN_FILE} 에 목록에 없는 동작이나 인자가 있어:\n${problems.join('\n')}`);
  for (const entry of entries) {
    if (!entry.loose) continue;
    for (const [name, schema] of Object.entries(entry.params.properties)) {
      // A sessionId description that already says what omitting it means keeps its own wording.
      const callerNote = name === 'sessionId' && !schema.description?.includes('생략하면') ? SESSION_NOTE : '';
      const notes = [schema.description, callerNote, entry.loose.includes(name) ? LOOSE_NOTE : ''].filter(Boolean);
      if (notes.length) schema.description = notes.join('. ');
    }
    delete entry.loose;
  }
}

function literalValue(ts, node) {
  if (ts.isStringLiteral(node)) return node.text;
  if (!ts.isObjectLiteralExpression(node)) throw new Error(`${KOREAN_FILE} 은 문자열과 객체 리터럴만 담아야 해.`);
  const value = {};
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))) throw new Error(`${KOREAN_FILE} 에 지원하지 않는 칸이 있어.`);
    if (Object.hasOwn(value, prop.name.text)) throw new Error(`${KOREAN_FILE} 에 같은 키가 두 번 있어: ${prop.name.text}`);
    value[prop.name.text] = literalValue(ts, prop.initializer);
  }
  return value;
}

function findAlias(ts, sourceFile, name) {
  const found = sourceFile.statements.find(statement => ts.isTypeAliasDeclaration(statement) && statement.name.text === name);
  if (!found) throw new Error(`${sourceFile.fileName} 에서 타입 ${name} 을 찾지 못했어. scripts/build-app-actions.mjs 의 SOURCES 를 맞춰 줘.`);
  return found;
}

// Parse the policy table syntactically. Unwrap only as const, satisfies and parentheses. Fail on unfamiliar expressions.
async function parseFile(ts, path) {
  return ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest, true);
}

function tableInitializer(ts, file, name) {
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const item of statement.declarationList.declarations) {
      if (!ts.isIdentifier(item.name) || item.name.text !== name) continue;
      let node = item.initializer;
      while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node))) node = node.expression;
      if (node) return node;
    }
  }
  throw new Error(`${file.fileName} 에서 ${name} 을 찾지 못했어.`);
}

// Convert { 'name': 'value' } to a Map. Require string keys and values unless keysOnly skips values like INVOKE_WINDOW.
// Resolve `...otherTable` within the same file, as when the app settings table spreads the old history table.
async function readStringTable(ts, path, name, { keysOnly = false } = {}) {
  const file = await parseFile(ts, path);
  const node = tableInitializer(ts, file, name);
  if (!ts.isObjectLiteralExpression(node)) throw new Error(`${path} 의 ${name} 은 객체 리터럴이어야 해(지원하지 않는 표현).`);
  const table = new Map();
  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop) && ts.isIdentifier(prop.expression)) {
      for (const [key, value] of await readStringTable(ts, path, prop.expression.text, { keysOnly })) table.set(key, value);
      continue;
    }
    if (!ts.isPropertyAssignment(prop) || !(ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))) throw new Error(`${path} 의 ${name} 에 지원하지 않는 칸이 있어.`);
    if (keysOnly) { table.set(prop.name.text, ''); continue; }
    if (!ts.isStringLiteral(prop.initializer)) throw new Error(`${path} 의 ${name}.${prop.name.text} 값이 문자열 리터럴이 아니야(지원하지 않는 표현).`);
    table.set(prop.name.text, prop.initializer.text);
  }
  return table;
}

async function readStringList(ts, path, name) {
  const node = tableInitializer(ts, await parseFile(ts, path), name);
  if (!ts.isArrayLiteralExpression(node)) throw new Error(`${path} 의 ${name} 은 배열 리터럴이어야 해(지원하지 않는 표현).`);
  return node.elements.map(element => {
    if (!ts.isStringLiteral(element)) throw new Error(`${path} 의 ${name} 에 문자열이 아닌 항목이 있어(지원하지 않는 표현).`);
    return element.text;
  });
}

// For memo and board channels, every 'lair:<kind>' action must be 'open' in IPC_AI and every open channel must be listed.
async function crossCheckChannels(ts, entries, verdicts) {
  for (const [channel, [table, path]] of Object.entries(CHANNEL_TABLES)) {
    const own = entries.filter(entry => entry.channel === channel).map(entry => `lair:${entry.kind}`);
    for (const name of own) {
      if (verdicts.get(name) !== 'open') throw new Error(`${channel} 동작 ${name} 의 판정이 'open' 이 아니야(${verdicts.get(name) ?? '없음'}). ${COVERAGE} 의 IPC_AI 를 맞춰 줘.`);
    }
    for (const name of (await readStringTable(ts, path, table, { keysOnly: true })).keys()) {
      if (verdicts.get(name) === 'open' && !own.includes(name)) throw new Error(`${name} 은 IPC_AI 에서 'open' 인데 ${channel} 동작 목록에 없어. ${path} 의 유니온을 맞춰 줘.`);
    }
  }
}

// Each action must appear exactly once across DESCRIPTIONS and ENGLISH_APP_ACTIONS.
// Collect keys from syntax alone and fail the build on missing, stale or overlapping entries.
// Require DESCRIPTIONS or a doc in APP_ACTION_KOREAN for Korean so the UI never shows just the name.
async function checkEnglishCoverage(ts, entries) {
  const described = new Set((await readStringTable(ts, DESCRIPTIONS_FILE, 'DESCRIPTIONS', { keysOnly: true })).keys());
  const englishTable = await readStringTable(ts, ENGLISH_FILE, 'ENGLISH_APP_ACTIONS');
  const english = new Set(englishTable.keys());
  const names = new Set(entries.map(entry => entry.name));
  const problems = [];
  const missing = [...names].filter(name => !described.has(name) && !english.has(name));
  if (missing.length) problems.push(`영어 설명이 없는 동작 ${missing.length}개(${ENGLISH_FILE} 에 더해 줘): ${missing.join(', ')}`);
  const noKorean = entries.filter(entry => !described.has(entry.name) && !entry.doc).map(entry => entry.name);
  if (noKorean.length) problems.push(`한국어 설명이 없는 동작 ${noKorean.length}개(${KOREAN_FILE} 의 doc 이나 ${DESCRIPTIONS_FILE} 의 D(한국어, 영어)로 더해 줘): ${noKorean.join(', ')}`);
  const stale = [...english].filter(name => !names.has(name));
  if (stale.length) problems.push(`${ENGLISH_FILE} 에 목록에 없는 이름이 있어(지워진 동작): ${stale.join(', ')}`);
  const twice = [...english].filter(name => described.has(name));
  const blank = [...englishTable].filter(([, value]) => !value.trim()).map(([name]) => name);
  if (blank.length) problems.push(`${ENGLISH_FILE} 에 빈 설명이 있어: ${blank.join(', ')}`);
  if (twice.length) problems.push(`${DESCRIPTIONS_FILE} 와 ${ENGLISH_FILE} 에 둘 다 있는 동작(한 곳에만 둬): ${twice.join(', ')}`);
  if (problems.length) throw new Error(`앱 동작 설명이 어긋나.\n${problems.join('\n')}`);
}

// APP_ACTION_ARGS_ENGLISH keys must match all generated parameter descriptions, including nested ones.
// Parse syntax only. Fail on missing or blank translations, stale keys or duplicate keys within an object.
function collectArgDescriptions(node, found) {
  if (Array.isArray(node)) { for (const item of node) collectArgDescriptions(item, found); return; }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'description' && typeof value === 'string') found.add(value);
    else if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      // Traverse only values because a property itself may be named description.
      for (const item of Object.values(value)) collectArgDescriptions(item, found);
    } else collectArgDescriptions(value, found);
  }
}

async function checkArgsEnglishCoverage(ts, entries) {
  const file = await parseFile(ts, ARGS_ENGLISH_FILE);
  const node = tableInitializer(ts, file, 'APP_ACTION_ARGS_ENGLISH');
  if (!ts.isObjectLiteralExpression(node)) throw new Error(`${ARGS_ENGLISH_FILE} 의 APP_ACTION_ARGS_ENGLISH 는 객체 리터럴이어야 해(지원하지 않는 표현).`);
  const table = await readStringTable(ts, ARGS_ENGLISH_FILE, 'APP_ACTION_ARGS_ENGLISH');
  const seen = new Set();
  const twice = [];
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name)) continue;
    if (seen.has(prop.name.text)) twice.push(prop.name.text);
    seen.add(prop.name.text);
  }
  const used = new Set();
  for (const entry of entries) collectArgDescriptions(entry.params, used);
  const problems = [];
  const missing = [...used].filter(text => !table.has(text));
  if (missing.length) problems.push(`영어 번역이 없는 인자 설명 ${missing.length}개(${ARGS_ENGLISH_FILE} 에 더해 줘):\n${missing.join('\n')}`);
  const stale = [...table.keys()].filter(text => !used.has(text));
  if (stale.length) problems.push(`${ARGS_ENGLISH_FILE} 에 생성물에 없는 원문이 있어(고쳐졌거나 지워진 설명):\n${stale.join('\n')}`);
  const blank = [...table].filter(([, value]) => !value.trim()).map(([text]) => text);
  if (blank.length) problems.push(`${ARGS_ENGLISH_FILE} 에 빈 번역이 있어:\n${blank.join('\n')}`);
  if (twice.length) problems.push(`${ARGS_ENGLISH_FILE} 에 같은 키가 두 번 있어:\n${twice.join('\n')}`);
  if (problems.length) throw new Error(`앱 동작 인자 설명 영어 번역이 어긋나.\n${problems.join('\n')}`);
}

// Approval cards and activity rows need a display name for each action under appActions.name.<full name> or appActions.name.<last kind>.
// Extract string keys by regex and fail on missing names to prevent raw English action names in card titles.
async function checkActionNames(entries) {
  const known = new Set();
  for (const path of NAME_FILES) {
    for (const match of (await readFile(path, 'utf8')).matchAll(/['"]appActions\.name\.([^'"]+)['"]\s*:/g)) known.add(match[1]);
  }
  const missing = entries.map(entry => entry.name).filter(name => !known.has(name) && !known.has(name.slice(name.lastIndexOf('.') + 1)));
  if (missing.length) throw new Error(`앱 동작 사람 말 이름이 없는 동작 ${missing.length}개(${NAME_FILES[0].replace(/[^/]+$/, '')} 에 더해 줘): ${missing.join(', ')}`);
}

function bridgeEntries(ts, checker, sourceFile) {
  const declaration = sourceFile.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === 'LairBridge');
  if (!declaration) throw new Error(`${CONTRACTS} 에서 LairBridge 를 찾지 못했어.`);
  const bridgeType = checker.getTypeAtLocation(declaration.name);
  return BRIDGE.map(spec => {
    const symbol = checker.getPropertyOfType(bridgeType, spec.method);
    if (!symbol) throw new Error(`LairBridge.${spec.method} 를 찾지 못했어. scripts/build-app-actions.mjs 의 BRIDGE 를 맞춰 줘.`);
    const method = symbol.declarations?.[0];
    const names = method && ts.isMethodSignature(method) ? method.parameters.map(param => (ts.isIdentifier(param.name) ? param.name.text : '')) : [];
    if (names.join() !== Object.keys(spec.params).join()) {
      throw new Error(`LairBridge.${spec.method} 인자(${names.join(', ')})가 목록 정의(${Object.keys(spec.params).join(', ')})와 달라. BRIDGE 를 맞춰 줘.`);
    }
    // Exclude aiOnly fields from signature checks above and from required fields.
    return { name: `bridge.${spec.method}`, channel: 'bridge', kind: spec.method,
      params: { type: 'object', properties: { ...spec.params, ...(spec.aiOnly ?? {}) }, required: Object.keys(spec.params) } };
  });
}

// Add optional AI arguments. Fail if the action is missing or the contract already defines the field.
function addAiOnlyParams(entries) {
  for (const [name, extra] of Object.entries(AI_ONLY_PARAMS)) {
    const entry = entries.find(item => item.name === name);
    if (!entry) throw new Error(`AI 전용 인자를 더할 동작 ${name} 이 목록에 없어. scripts/build-app-actions.mjs 의 AI_ONLY_PARAMS 를 맞춰 줘.`);
    for (const [field, schema] of Object.entries(extra)) {
      if (Object.hasOwn(entry.params.properties, field)) throw new Error(`${name} 에 ${field} 칸이 이미 있어. AI_ONLY_PARAMS 에서 빼 줘.`);
      entry.params.properties[field] = schema;
    }
  }
}

const COMMANDS = 'src/shared/commands.ts';
const COMMAND_NAMES = 'src/shared/i18n/commands.ts';
const SCREEN_AI_FILE = 'src/shared/screen-ai-commands.ts';
const SCREEN_AI = new Set(['view', 'setting', 'read', 'change']);
const VIEW_SESSION_NOTE = '대상 대화 번호(비우면 이 대화), 그 대화가 화면에 보여야 함';
const BY_TARGET_SESSION_NOTE = '대상 대화 번호(비우면 이 대화), 그 대화의 칸이 보이지 않아도 됨';

// Read commands.ts and SCREEN_AI_COMMANDS in screen-ai-commands.ts. Include only view, setting, read and change
// as 'screen.<id>'. Skip closed or missing ai values and fail on name collisions across tables.
// Parse just the three table and dictionary files without a TypeScript program or type checking to keep generation fast.
// Standard commands have empty params. AI commands derive params from args, including string maxLength and required flags.
// Add optional sessionId to view commands unless callerOnly is true. Window-wide setting and read commands take no session.
async function screenEntries(ts) {
  const parse = async path => ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const unwrap = node => { let current = node; while (current && !ts.isArrayLiteralExpression(current) && !ts.isObjectLiteralExpression(current) && current.expression) current = current.expression; return current; };
  const declared = (file, name) => {
    for (const statement of file.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const item of statement.declarationList.declarations) if (ts.isIdentifier(item.name) && item.name.text === name && item.initializer) return item.initializer;
    }
    return undefined;
  };

  const table = unwrap(declared(await parse(COMMANDS), 'COMMAND_TABLE'));
  if (!table || !ts.isArrayLiteralExpression(table)) throw new Error(`${COMMANDS} 에서 COMMAND_TABLE 배열을 찾지 못했어. scripts/build-app-actions.mjs 의 screenEntries 를 맞춰 줘.`);

  // Use the Korean 'commands.<id>' entry in defineKo({...}) for doc, falling back to id.
  const names = new Map();
  const call = declared(await parse(COMMAND_NAMES), 'ko');
  const dictionary = call && ts.isCallExpression(call) ? call.arguments[0] : undefined;
  if (dictionary && ts.isObjectLiteralExpression(dictionary)) {
    for (const prop of dictionary.properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))) continue;
      if (ts.isStringLiteralLike(prop.initializer) && prop.name.text.startsWith('commands.')) names.set(prop.name.text.slice('commands.'.length), prop.initializer.text);
    }
  }

  const screenParams = (ai, properties, required, callerOnly = false, byTarget = false) => ({
    type: 'object',
    properties: ai === 'view' && !callerOnly ? { ...properties, sessionId: { type: 'string', description: byTarget ? BY_TARGET_SESSION_NOTE : VIEW_SESSION_NOTE } } : properties,
    ...(required.length ? { required } : {}),
  });
  const entries = [];
  const tableIds = new Set();
  for (const element of table.elements) {
    const item = unwrap(element);
    if (!item || !ts.isObjectLiteralExpression(item)) continue;
    let id;
    let ai;
    for (const prop of item.properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
      const value = ts.isStringLiteralLike(prop.initializer) ? prop.initializer.text : ts.isIdentifier(prop.initializer) ? prop.initializer.text : undefined;
      if (prop.name.text === 'id') id = value;
      else if (prop.name.text === 'ai') ai = value;
    }
    if (id) tableIds.add(id);
    if (!id || !SCREEN_AI.has(ai)) continue;
    const doc = names.get(id) ?? id;
    entries.push({ name: `screen.${id}`, channel: 'screen', kind: id, ai, params: screenParams(ai, {}, []), doc });
  }
  if (!entries.length) throw new Error(`${COMMANDS} 에서 ai 가 view·setting 인 화면 명령을 찾지 못했어.`);

  const aiTable = unwrap(declared(await parse(SCREEN_AI_FILE), 'SCREEN_AI_COMMANDS'));
  if (!aiTable || !ts.isObjectLiteralExpression(aiTable)) throw new Error(`${SCREEN_AI_FILE} 에서 SCREEN_AI_COMMANDS 객체를 찾지 못했어. scripts/build-app-actions.mjs 의 screenEntries 를 맞춰 줘.`);
  const keyOf = prop => (ts.isPropertyAssignment(prop) && (ts.isStringLiteralLike(prop.name) || ts.isIdentifier(prop.name)) ? prop.name.text : undefined);
  // Apply the same rules to each allowed value in an array literal. One unreadable element makes the entire array undefined.
  // Resolve named values only for array constants in theme-catalog.ts.
  const themeCatalog = await parse('src/shared/theme-catalog.ts');
  const literalOf = node => {
    if (ts.isIdentifier(node)) {
      const initializer = declared(themeCatalog, node.text);
      const list = initializer ? unwrap(initializer) : undefined;
      return list && ts.isArrayLiteralExpression(list) ? literalOf(list) : undefined;
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items = node.elements.map(literalOf);
      return items.every(item => item !== undefined) ? items : undefined;
    }
    return ts.isStringLiteralLike(node) ? node.text : ts.isNumericLiteral(node) ? Number(node.text) : node.kind === ts.SyntaxKind.TrueKeyword ? true : undefined;
  };
  for (const prop of aiTable.properties) {
    const id = keyOf(prop);
    const body = id ? unwrap(prop.initializer) : undefined;
    if (!id || !body || !ts.isObjectLiteralExpression(body)) throw new Error(`${SCREEN_AI_FILE} 의 SCREEN_AI_COMMANDS 에 지원하지 않는 칸이 있어.`);
    if (tableIds.has(id)) throw new Error(`화면 명령 이름 ${id} 이 ${COMMANDS} 의 COMMAND_TABLE 과 ${SCREEN_AI_FILE} 에 둘 다 있어.`);
    let ai;
    let callerOnly = false;
    let byTarget = false;
    const properties = {};
    const required = [];
    for (const field of body.properties) {
      if (keyOf(field) === 'ai') ai = literalOf(field.initializer);
      else if (keyOf(field) === 'callerOnly') callerOnly = literalOf(field.initializer) === true;
      else if (keyOf(field) === 'byTarget') byTarget = literalOf(field.initializer) === true;
      else if (keyOf(field) === 'args') {
        const args = unwrap(field.initializer);
        if (!args || !ts.isObjectLiteralExpression(args)) throw new Error(`${SCREEN_AI_FILE} 의 ${id}.args 는 객체 리터럴이어야 해.`);
        for (const arg of args.properties) {
          const name = keyOf(arg);
          const definition = name ? unwrap(arg.initializer) : undefined;
          if (!name || !definition || !ts.isObjectLiteralExpression(definition)) throw new Error(`${SCREEN_AI_FILE} 의 ${id}.args 에 지원하지 않는 칸이 있어.`);
          const spec = Object.fromEntries(definition.properties.map(item => [keyOf(item), literalOf(item.initializer)]));
          if (!['string', 'number', 'boolean'].includes(spec.type)) throw new Error(`${SCREEN_AI_FILE} 의 ${id}.args.${name} 형식을 읽지 못했어.`);
          // Map values, min and maxValue to enum, minimum and maximum so the backend rejects invalid arguments before dispatch.
          properties[name] = {
            type: spec.type,
            ...(spec.type === 'string' && typeof spec.max === 'number' ? { maxLength: spec.max } : {}),
            ...(spec.type === 'string' && Array.isArray(spec.values) && spec.values.length ? { enum: spec.values } : {}),
            ...(spec.type === 'number' && typeof spec.min === 'number' ? { minimum: spec.min } : {}),
            ...(spec.type === 'number' && typeof spec.maxValue === 'number' ? { maximum: spec.maxValue } : {}),
          };
          if (spec.required === true) required.push(name);
        }
      }
    }
    if (!SCREEN_AI.has(ai)) throw new Error(`${SCREEN_AI_FILE} 의 ${id} 등급(${ai})을 읽지 못했어.`);
    entries.push({ name: `screen.${id}`, channel: 'screen', kind: id, ai, params: screenParams(ai, properties, required, callerOnly, byTarget), doc: `${names.get(`ai.${id}`) ?? id}` });
  }
  return entries;
}

export async function buildAppActions({ output = OUTPUT } = {}) {
  const ts = (await import('typescript')).default;
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  if (config.error) throw new Error('tsconfig.json 을 읽지 못했어.');
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  const extraFiles = [...new Set(SOURCES.map(([, , file]) => file).filter(Boolean))];
  const program = ts.createProgram({ rootNames: [resolve(CONTRACTS), ...extraFiles.map(file => resolve(file))], options: { ...parsed.options, noEmit: true } });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(resolve(CONTRACTS));
  if (!sourceFile) throw new Error(`${CONTRACTS} 를 열지 못했어.`);
  const converter = createConverter(ts, checker, sourceFile);

  // Group variants by channel.kind, merging repeated kinds such as first-run and replace into one entry each.
  const groups = new Map();
  for (const [channel, typeName, file] of SOURCES) {
    const owner = file ? program.getSourceFile(resolve(file)) : sourceFile;
    if (!owner) throw new Error(`${file} 를 열지 못했어.`);
    const alias = findAlias(ts, owner, typeName);
    const variants = collectVariants(ts, checker, converter, checker.getTypeFromTypeNode(alias.type), sourceFile);
    if (!variants.length) throw new Error(`${typeName} 에서 kind 를 가진 분기를 찾지 못했어.`);
    for (const variant of variants) {
      for (const kind of variant.kinds) {
        // Users can also read effect history via request. Keep it under history in the AI catalog.
        // set-answer-detail is a deprecated no-op kept for older remote views and phones.
        if (channel === 'request' && (kind === 'list-effects' || kind === 'set-answer-detail')) continue;
        const key = `${channel}.${kind}`;
        const group = groups.get(key) ?? { channel, kind, variants: [] };
        group.variants.push(variant);
        groups.set(key, group);
      }
    }
  }
  // Filter out shell actions and fail on stale names missing from the source.
  const shellNames = await readStringList(ts, COVERAGE, 'SHELL_ACTIONS');
  const stale = shellNames.filter(name => !groups.has(name));
  if (stale.length) throw new Error(`${COVERAGE} 의 SHELL_ACTIONS 에 원천에 없는 이름이 있어: ${stale.join(', ')}`);
  for (const name of shellNames) groups.delete(name);

  const entries = [...[...groups.values()].map(group => buildEntry(group.channel, group.kind, group.variants)), ...bridgeEntries(ts, checker, sourceFile), ...await screenEntries(ts)];
  await applyKorean(ts, entries);
  addAiOnlyParams(entries);
  await crossCheckChannels(ts, entries, new Map([...await readStringTable(ts, COVERAGE, 'IPC_AI'), ...await readStringTable(ts, COVERAGE, 'HISTORY_AI_ONLY_AI'), ...await readStringTable(ts, COVERAGE, 'APP_AI_ONLY_AI')]));
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (entries.length < 100) throw new Error(`앱 동작이 ${entries.length}개뿐이야. 계약 읽기가 어긋났는지 확인해 줘.`);
  const names = new Set(entries.map(entry => entry.name));
  if (names.size !== entries.length) throw new Error('앱 동작 이름이 겹쳐.');
  await checkEnglishCoverage(ts, entries);
  await checkArgsEnglishCoverage(ts, entries);
  await checkActionNames(entries);

  const json = JSON.stringify(entries);
  if (json.includes(process.cwd()) || json.includes('/Users/')) throw new Error('앱 동작 목록에 절대 경로가 들어갔어.');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${json}\n`);
  const byChannel = {};
  for (const entry of entries) byChannel[entry.channel] = (byChannel[entry.channel] ?? 0) + 1;
  console.log(`앱 동작 목록 ${entries.length}개(${Object.entries(byChannel).map(([channel, count]) => `${channel} ${count}`).join(', ')}) · ${(Buffer.byteLength(json) / 1024).toFixed(1)}KB → ${output}`);
  return { count: entries.length, bytes: Buffer.byteLength(json), byChannel };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await buildAppActions();
