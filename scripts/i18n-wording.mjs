// check-structure.mjs checks Korean UI wording (docs/design/ui-voice.md). Run directly to see every flagged line.
// banmal detects informal, conversational polite and plain endings. josa flags fixed or paired particles after variables. vars compares Korean and English variable names.
// plain flags expressions people don't use day to day (docs/design/ui-voice.md). Only confirmed ones are listed; keep each narrow enough to pass ordinary Korean.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIR = join(ROOT, 'src/shared/i18n');

const ENDING_BEFORE_MARK = /(?:(?<!니)다|[어아야해돼줘네래군요죠]|거지|하지|할게|줄게|볼게|을게|할까)$/u;
const ENDING_ALLOWED = /(?:세요|주세요|시오|바다|판다)$/u;
const ENDING_BARE = /(?:했어|됐어|없어|있어|않아|해 줘|해줘|이야|거야|어요|아요|해요|돼요|예요|에요|네요|까요|나요|했다|한다|된다|없다|있다|않다)$/u;
const JOSA_AFTER_HOLE = /\}['’"”』」)\]]*(?:은|는|이|가|을|를|과|와|으로|로)(?![가-힣(])/u;
const JOSA_PAIR = /은\(는\)|는\(은\)|이\(가\)|가\(이\)|을\(를\)|를\(을\)|과\(와\)|와\(과\)|\(으\)로/u;

const PLAIN = /손이? ?필요|못 옮|단추|갈래|까닭|실행부|확인표|공급처|보호값|초점 칸|첨부 실물|실물 (?:파일|폴더)|원본 실물|종류 거름|거름을|싣[지습]|실립니다|한도에 닿|결과 불명|설치된 Lair/u;

// Exclude engine instructions and AI quotation prefixes. Put example user prompts in double quotes or under the keys below.
const EXEMPT = /^(?:commands\.ai\.|policy\.lairRules$|changes\.quote\.|wireWork\.taskRun\.judge|workGit\.wt\.merge\.fixRequest$|migrate\.memPaste\.prompt$|browser\.quote\.|migrate\.import\.card\.(?:fill|organize)Text$|settings\.rules\.placeholder$)/u;

function banmal(text) {
  for (const raw of text.replace(/"[^"\n]*"/gu, '""').split(/(?<=[.!?…])\s+|\n/u)) {
    const sentence = raw.replace(/[\s'’"”』」)\]]+$/u, '');
    const marked = /[.!?]$/u.test(sentence);
    const body = sentence.replace(/[.!?…\s'’"”』」)\]]+$/u, '');
    if (!/[가-힣]$/u.test(body) || ENDING_ALLOWED.test(body)) continue;
    if ((marked ? ENDING_BEFORE_MARK : ENDING_BARE).test(body)) return true;
  }
  return false;
}

/** Collect quoted strings and template fragments from value expressions, representing ${expression} with {}. */
function texts(node, out) {
  if (ts.isStringLiteralLike(node)) out.push(node.text);
  else if (ts.isTemplateExpression(node)) {
    out.push(node.head.text + node.templateSpans.map(span => '{}' + span.literal.text).join(''));
    for (const span of node.templateSpans) texts(span.expression, out);
    return out;
  }
  // Skip comparison operands such as 'a' in 'a' === x.
  ts.forEachChild(node, child => { texts(child, out); });
  return out;
}

/** Extract variables from {name} in strings and p.name in functions. */
function variables(node) {
  const names = new Set();
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parameter = node.parameters[0]?.name;
    const walk = child => {
      if (parameter && ts.isIdentifier(parameter) && ts.isPropertyAccessExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === parameter.text) names.add(child.name.text);
      ts.forEachChild(child, walk);
    };
    walk(node.body);
    if (parameter && ts.isObjectBindingPattern(parameter)) for (const element of parameter.elements) names.add((element.propertyName ?? element.name).getText());
  } else for (const text of texts(node, [])) for (const match of text.matchAll(/\{(\w+)\}/gu)) names.add(match[1]);
  return names;
}

function dictionaries(source) {
  const found = { ko: [], en: [] };
  const walk = node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const lang = node.expression.text === 'defineKo' ? 'ko' : node.expression.text === 'defineEn' ? 'en' : undefined;
      const object = lang && node.arguments[lang === 'ko' ? 0 : 1];
      if (object && ts.isObjectLiteralExpression(object)) {
        for (const property of object.properties) if (ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.name)) found[lang].push(property);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
}

// Keys that intentionally use different variables across languages.
const VARS_OK = new Set(['panes.remote.viewingTail', 'wireEngine.blocked.missing']);

export function checkWording() {
  const problems = [];
  const files = readdirSync(DIR, { recursive: true }).filter(name => name.endsWith('.ts') && name !== 'core.ts' && name !== 'migrated.ts').sort();
  for (const name of files) {
    const path = join(DIR, name);
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const { ko, en } = dictionaries(source);
    const english = new Map(en.map(property => [property.name.text, property.initializer]));
    for (const property of ko) {
      const line = source.getLineAndCharacterOfPosition(property.getStart()).line + 1;
      const at = `${relative(ROOT, path)}:${line} ${property.name.text}`;
      if (EXEMPT.test(property.name.text)) continue;
      const all = texts(property.initializer, []).filter(text => /[가-힣]/u.test(text));
      const hit = kind => problems.push({ kind, at, text: all.join(' ⏎ ') });
      if (!/^settings\.search\..+\.words$/u.test(property.name.text) && all.some(text => /문맥|컨텍스트/u.test(text))) hit('context');
      if (all.some(banmal)) hit('banmal');
      // Search keywords keep old words so people can still find a setting by them.
      if (!/\.words$|^commands\.kw\./u.test(property.name.text) && all.some(text => PLAIN.test(text))) hit('plain');
      // {} marks template substitutions and {name} marks string placeholders.
      if (all.some(text => JOSA_AFTER_HOLE.test(text) || JOSA_PAIR.test(text))) hit('josa');
      const other = english.get(property.name.text);
      if (other && !VARS_OK.has(property.name.text)) {
        // Wire messages take localized pairs (reason/reasonEn, listKo/listEn). English may add counts (n, count, …N) for plurals.
        const pair = name => name === 'ko' || name === 'en' ? 'detail' : name.replace(/(?:En|Ko)$/u, '');
        const a = new Set([...variables(property.initializer)].map(pair));
        const b = new Set([...variables(other)].map(pair));
        if ([...a].some(name => !b.has(name)) || [...b].some(name => !a.has(name) && !/^(?:n|count|\w+N)$/u.test(name))) problems.push({ kind: 'vars', at, text: `ko(${[...a].sort()}) en(${[...b].sort()})` });
      }
    }
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkWording();
  for (const { kind, at, text } of problems) console.log(`${kind}\t${at}\t${text.replace(/\n/g, '\\n')}`);
  console.error(Object.entries(Object.groupBy(problems, problem => problem.kind)).map(([kind, list]) => `${kind} ${list.length}`).join(' · ') || '걸린 줄 없음');
}
