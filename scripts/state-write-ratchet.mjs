import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { tsFiles } from './i18n-check.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const limitsPath = join(root, 'scripts/state-write-limits.json');

const STATE_FILE = 'src/renderer/state.ts';
const FOLDERS = ['src/renderer', 'src/web'];
// Methods that mutate fields on their receiver.
const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);

export function readLimits() {
  if (!existsSync(limitsPath)) return {};
  return JSON.parse(readFileSync(limitsPath, 'utf8'));
}

function unwrap(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
  return current;
}

// Return the leftmost identifier in a property access (a.b, a['b']) or undefined for other expressions.
function accessRoot(node) {
  let current = unwrap(node);
  if (!ts.isPropertyAccessExpression(current) && !ts.isElementAccessExpression(current)) return undefined;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) current = unwrap(current.expression);
  return ts.isIdentifier(current) ? current.text : undefined;
}

function isAppAccess(node) { return accessRoot(node) === 'app'; }

function isAssignment(kind) {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

// Check destructuring targets for app accesses, including arrays, objects, defaults, rest and nested patterns.
function patternHasApp(target) {
  const current = unwrap(target);
  if (isAppAccess(current)) return true;
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) return patternHasApp(current.left);
  if (ts.isSpreadElement(current)) return patternHasApp(current.expression);
  if (ts.isArrayLiteralExpression(current)) return current.elements.some(patternHasApp);
  if (ts.isObjectLiteralExpression(current)) {
    return current.properties.some(property => {
      if (ts.isPropertyAssignment(property)) return patternHasApp(property.initializer);
      if (ts.isSpreadAssignment(property)) return patternHasApp(property.expression);
      return false;
    });
  }
  return false;
}

function isStringKey(node) { return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node); }

// Check whether a declaration binds app, including within destructuring patterns.
function declaresApp(name) {
  if (ts.isIdentifier(name)) return name.text === 'app';
  return name.elements.some(element => !ts.isOmittedExpression(element) && declaresApp(element.name));
}

function enclosing(node, test) {
  let current = node.parent;
  while (current && !test(current)) current = current.parent;
  return current;
}

const isFunctionScope = node => ts.isFunctionLike(node) || ts.isSourceFile(node);
const isBlockScope = node => ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node)
  || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node);

// var spans the enclosing function body or source file and leaves parameter defaults unshadowed.
function varScope(list) {
  const owner = enclosing(list, isFunctionScope);
  return owner && !ts.isSourceFile(owner) && owner.body ? owner.body : owner;
}

// Find scopes with a local app binding. Parameters span the function. let/const span the enclosing block, file or for loop.
// var spans the function body or file. Function and class declarations span the enclosing block in strict modules.
// Catch variables span the catch block. Named function and class expressions bind names inside the expression.
function shadowScopes(source) {
  const scopes = [];
  const visit = node => {
    if (ts.isParameter(node) && declaresApp(node.name)) scopes.push(node.parent);
    else if (ts.isVariableDeclaration(node) && declaresApp(node.name)) {
      const list = node.parent;
      if (ts.isCatchClause(list)) scopes.push(list.block);
      else if (ts.isVariableDeclarationList(list)) {
        const owner = list.parent;
        const forLike = (ts.isForStatement(owner) || ts.isForInStatement(owner) || ts.isForOfStatement(owner)) && owner.initializer === list;
        if (forLike && (list.flags & ts.NodeFlags.BlockScoped)) scopes.push(owner);
        else if (list.flags & ts.NodeFlags.BlockScoped) scopes.push(enclosing(list, isBlockScope));
        else scopes.push(varScope(list));
      }
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === 'app') scopes.push(enclosing(node, isBlockScope));
    else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name?.text === 'app') scopes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scopes.filter(Boolean).map(scope => ({ pos: scope.getStart(source), end: scope.end }));
}

// Lazily create and cache one TypeScript program for all renderer files in this module.
// OWNED includes only fields declared directly by interface Pane in state.ts, excluding PaneDisplay. Fail if Pane is missing.
let analysis;
function getAnalysis() {
  if (analysis) return analysis;
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(`tsconfig.json 을 읽지 못했어: ${ts.flattenDiagnosticMessageText(config.error.messageText, '\n')}`);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const files = FOLDERS.flatMap(folder => tsFiles(join(root, folder)));
  const program = ts.createProgram(files, { ...parsed.options, noEmit: true });
  const stateSource = program.getSourceFile(join(root, STATE_FILE));
  if (!stateSource) throw new Error(`${STATE_FILE} 를 프로그램에서 찾지 못했어.`);
  const paneDecl = stateSource.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === 'Pane');
  if (!paneDecl) throw new Error(`${STATE_FILE} 에서 interface Pane 을 찾지 못했어. 칸 대화 상태 검사를 할 수 없다.`);
  const owned = new Set(paneDecl.members.map(member => member.name && (ts.isIdentifier(member.name) || isStringKey(member.name)) ? member.name.text : undefined).filter(Boolean));
  analysis = { program, checker: program.getTypeChecker(), paneDecl, owned };
  return analysis;
}

const PANE_WHOLE = '(칸 전체)';
const PANE_COMPUTED = '(계산 키)';

function isAccess(node) { return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node); }

// Check whether the name's symbol is declared directly on Pane. Test owned first to reduce type queries.
function isPaneMember(nameNode, text) {
  const { checker, paneDecl, owned } = getAnalysis();
  if (!owned.has(text)) return false;
  return checker.getSymbolAtLocation(nameNode)?.declarations?.some(declaration => declaration.parent === paneDecl) ?? false;
}

// Check whether the expression or any constituent of its union or intersection type is Pane.
function isPaneTyped(node) {
  const { checker, paneDecl } = getAnalysis();
  const isPane = type => (type.isUnion() || type.isIntersection() ? type.types.some(isPane) : type.getSymbol()?.declarations?.some(declaration => declaration === paneDecl) ?? false);
  return isPane(checker.getTypeAtLocation(node));
}

// Walk left along the write target's access chain and return the first field declared directly by Pane or undefined.
function paneInChain(target) {
  let current = unwrap(target);
  while (isAccess(current)) {
    if (ts.isPropertyAccessExpression(current)) {
      if (isPaneMember(current.name, current.name.text)) return current.name.text;
    } else if (isStringKey(current.argumentExpression)) {
      if (isPaneMember(current.argumentExpression, current.argumentExpression.text)) return current.argumentExpression.text;
    } else if (isPaneTyped(current.expression)) return PANE_COMPUTED;
    current = unwrap(current.expression);
  }
  return undefined;
}

// Visit each destructuring assignment target in the same order as patternHasApp.
function paneInPattern(target) {
  const current = unwrap(target);
  if (isAccess(current)) return paneInChain(current);
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) return paneInPattern(current.left);
  if (ts.isSpreadElement(current)) return paneInPattern(current.expression);
  if (ts.isArrayLiteralExpression(current)) return firstDefined(current.elements, paneInPattern);
  if (ts.isObjectLiteralExpression(current)) {
    return firstDefined(current.properties, property => {
      if (ts.isPropertyAssignment(property)) return paneInPattern(property.initializer);
      if (ts.isSpreadAssignment(property)) return paneInPattern(property.expression);
      return undefined;
    });
  }
  return undefined;
}

function firstDefined(items, find) {
  for (const item of items) {
    const found = find(item);
    if (found !== undefined) return found;
  }
  return undefined;
}

// For writes return { at: counted node, target: destination expression, pattern?: destructuring pattern, assign?: first Object.assign argument }. Otherwise return undefined.
function writeSite(node) {
  if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
    const pattern = node.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(node.left) || ts.isObjectLiteralExpression(node.left));
    return { at: node, target: node.left, pattern };
  }
  if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) return { at: node.initializer, target: node.initializer, pattern: true };
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) return { at: node, target: node.operand };
  if (ts.isDeleteExpression(node)) return { at: node, target: node.expression };
  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression);
    if (ts.isPropertyAccessExpression(callee) && MUTATORS.has(callee.name.text)) return { at: node, target: callee.expression };
    if (ts.isElementAccessExpression(callee) && isStringKey(callee.argumentExpression) && MUTATORS.has(callee.argumentExpression.text)) return { at: node, target: callee.expression };
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'Object' && callee.name.text === 'assign' && node.arguments.length) {
      return { at: node, target: unwrap(node.arguments[0]), assign: true };
    }
  }
  return undefined;
}

function appWrite({ target, pattern, assign }) {
  if (assign) return isAppAccess(target) || (ts.isIdentifier(target) && target.text === 'app');
  return pattern ? patternHasApp(target) : isAppAccess(target);
}

// Return the field name for pane session state writes, PANE_WHOLE for Object.assign targeting a Pane, or undefined otherwise.
function paneWrite({ target, pattern, assign }) {
  if (pattern) return paneInPattern(target);
  const named = paneInChain(target);
  if (named !== undefined) return named;
  return assign && isPaneTyped(target) ? PANE_WHOLE : undefined;
}

// Collect app writes per renderer file, separating local app bindings into shadowed and marking pane session state writes with pane.
// Count each node once. Skip pane checks for writes already classified as app writes.
// Count pane.terminal.draft = … because terminal is a pane field.
// Exclude TerminalState writes through the terminal module's own variables, local aliases of pane fields (const w = pane.anchorLoading; w.ids = …),
// writes cast to another type with as and computed keys on non-Pane objects. Count computed Pane writes such as pane[key] = ….
function scanFile(rel, source) {
  const lines = source.text.split('\n');
  const sites = [];
  const shadowed = [];
  const scopes = shadowScopes(source);
  const note = (node, pane) => {
    const start = node.getStart(source);
    const line = source.getLineAndCharacterOfPosition(start).line;
    const site = { line: line + 1, text: (lines[line] ?? '').trim() };
    if (pane !== undefined) {
      sites.push({ ...site, pane });
      return;
    }
    (scopes.some(scope => start >= scope.pos && start < scope.end) ? shadowed : sites).push(site);
  };
  const visit = node => {
    const write = writeSite(node);
    if (write) {
      const app = appWrite(write);
      const pane = app ? undefined : paneWrite(write);
      if (app || pane !== undefined) {
        note(write.at, pane);
        if (ts.isBinaryExpression(node) && write.pattern) {
          // Visit only the right side to avoid double-counting default assignments (= o) inside patterns.
          visit(node.right);
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { sites, shadowed };
}

export function measureStateWrites() {
  const results = [];
  const { program } = getAnalysis();
  for (const folder of FOLDERS) {
    for (const path of tsFiles(join(root, folder))) {
      const file = relative(root, path).split('\\').join('/');
      if (file === STATE_FILE) continue;
      const source = program.getSourceFile(path);
      if (!source) throw new Error(`${file}: 프로그램에서 읽지 못했어.`);
      const { sites, shadowed } = scanFile(file, source);
      results.push({ file, count: sites.length, sites, shadowed });
    }
  }
  return results.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// Fail on direct UI state writes above the cap or in unlisted files. With requireTight, fail below the cap too.
export function checkStateWrites({ requireTight = false } = {}) {
  const problems = [];
  const limits = readLimits();
  const measured = measureStateWrites();
  const counts = new Map(measured.map(({ file, count }) => [file, count]));
  let total = 0;
  for (const { file, count, sites } of measured) {
    total += count;
    const paneHint = sites.some(site => site.pane !== undefined) ? ' 칸 대화 상태 쓰기는 state.ts 함수(showLatestWindow·setTurnWindow·beginAnchorLoad 같은)를 써라.' : '';
    if (!(file in limits)) {
      if (count > 0) problems.push(`${file}: 기록에 없는 파일에서 화면 상태 쓰기(app·칸 대화 상태)가 ${count}개 나왔어. 새 쓰기는 state.ts 에 바꾸기 함수를 두고 그걸 불러라(구조 규칙 6).${paneHint} 어디인지는 node scripts/state-write-ratchet.mjs --list ${file}.`);
    } else if (count > limits[file]) {
      problems.push(`${file}: 화면 상태 쓰기(app·칸 대화 상태) ${count}개로 상한 ${limits[file]}개를 ${count - limits[file]}개 넘었어. state.ts 의 바꾸기 함수를 써라(구조 규칙 6).${paneHint} 어디서 늘었는지는 node scripts/state-write-ratchet.mjs --list ${file}.`);
    }
  }
  for (const [file, limit] of Object.entries(limits)) {
    const count = counts.get(file) ?? 0;
    if (requireTight && count < limit) problems.push(`${file}: 화면 상태 쓰기(app·칸 대화 상태) ${count}개로 상한 ${limit}개보다 ${limit - count}개 적어. node scripts/check-structure.mjs --lower-limits 로 상한을 내려라.`);
  }
  return { ok: problems.length === 0, problems, total };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const listAt = process.argv.indexOf('--list');
  if (listAt !== -1) {
    const file = process.argv[listAt + 1];
    if (!file) { console.error('사용법: node scripts/state-write-ratchet.mjs --list <파일>'); process.exit(1); }
    const found = measureStateWrites().find(item => item.file === file);
    if (!found) { console.error(`${file}: 검사하는 파일이 아니야.`); process.exit(1); }
    for (const { line, text, pane } of found.sites) console.log(`${file}:${line}: ${text.replace(/\s+/g, ' ').slice(0, 120)}${pane === undefined ? '' : ` (칸 대화 상태: ${pane})`}`);
    for (const { line, text } of found.shadowed) console.log(`${file}:${line}: ${text.replace(/\s+/g, ' ').slice(0, 120)} (가림, 세지 않음)`);
    console.log(`${file}: 화면 상태 쓰기(app·칸 대화 상태) ${found.count}개`);
  } else if (process.argv.includes('--write-limits')) {
    if (existsSync(limitsPath)) {
      console.error('이미 상한 기록이 있어. 내리기는 node scripts/check-structure.mjs --lower-limits 로 한다.');
      process.exit(1);
    }
    const limits = {};
    for (const { file, count } of measureStateWrites()) if (count > 0) limits[file] = count;
    writeFileSync(limitsPath, `${JSON.stringify(limits, null, 2)}\n`);
    console.log(`상한을 새로 썼어: 파일 ${Object.keys(limits).length}개, 합계 ${Object.values(limits).reduce((sum, value) => sum + value, 0)}`);
  } else {
    const limits = readLimits();
    let total = 0;
    for (const { file, count, shadowed } of measureStateWrites()) {
      total += count;
      if (count > 0 || file in limits || shadowed.length > 0) console.log(`${file} ${count}${file in limits ? `/${limits[file]}` : ''}${shadowed.length > 0 ? ` (app 이라는 지역 이름이 가린 쓰기 ${shadowed.length}개, 세지 않음)` : ''}`);
    }
    console.log(`합계 ${total}`);
  }
}
