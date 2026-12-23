// Create a workspace and project, register a skill from a temporary source, list and toggle it, reject duplicates and invalid sources, then unregister it.
// Unregistering deletes unchanged copies but retains edits and returns copiesPreserved and notice. No engines run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SKILL_MD = '---\nname: hello-skill\ndescription: 인사하는 짧은 스킬\n---\n\n# 인사\n\n사용자에게 한국어로 인사한다.\n';
const GUIDE_MD = '# 안내\n\n보조 문서.\n';

test('S3 사용자 스킬', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };

    // Register a project under the workspace using resolved paths.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    mkdirSync(join(work, 'proj'));
    const projectPath = realpathSync(join(work, 'proj'));
    const snapshot = must(await session.raw({ kind: 'add-project', path: projectPath }), 'add-project');
    const project = snapshot.projects.find(item => item.path === projectPath);
    assert.ok(project, '프로젝트가 스냅숏에 있어야 해');
    const projectId = project.id;

    // The source sits outside the project under the temporary root. Its directory name determines the copy name.
    const source = join(session.root, 'skill-src', 'hello-skill');
    mkdirSync(join(source, 'docs'), { recursive: true });
    writeFileSync(join(source, 'SKILL.md'), SKILL_MD);
    writeFileSync(join(source, 'docs', 'guide.md'), GUIDE_MD);
    const noSkillMd = join(session.root, 'skill-src', 'no-skill-md');
    mkdirSync(noSkillMd, { recursive: true });
    writeFileSync(join(noSkillMd, 'README.md'), '스킬 본문 없음\n');
    const missingFolder = join(session.root, 'skill-src', 'not-there');

    const copyOf = (engine) => join(projectPath, engine === 'claude' ? '.claude' : '.agents', 'skills', 'hello-skill');
    // Record file existence and contents in the copy directory and let normalization handle paths.
    const copies = () => Object.fromEntries(['claude', 'codex'].map(engine => {
      const folder = copyOf(engine);
      const skill = join(folder, 'SKILL.md');
      const guide = join(folder, 'docs', 'guide.md');
      return [engine, {
        folder: existsSync(folder),
        skill: existsSync(skill) ? readFileSync(skill, 'utf8') : null,
        guide: existsSync(guide) ? readFileSync(guide, 'utf8') : null,
      }];
    }));
    const states = [];

    must(await session.call('list-empty', { kind: 'lair-custom-skills-list', projectId }), 'list-empty');
    assert.deepStrictEqual(copies().claude, { folder: false, skill: null, guide: null });

    // Expose the registration ID in the response before later requests use it.
    const registered = must(await session.call('register', { kind: 'lair-custom-skill-register', projectId, sourceFolder: source, engines: ['claude', 'codex'] }), 'register');
    assert.equal(registered.skills.length, 1);
    const skillId = registered.skills[0].id;
    states.push({ step: 'after-register', copies: copies() });
    assert.equal(copies().claude.skill, SKILL_MD);
    assert.equal(copies().codex.skill, SKILL_MD);
    assert.equal(copies().claude.guide, GUIDE_MD);

    must(await session.call('list-registered', { kind: 'lair-custom-skills-list', projectId }), 'list-registered');
    must(await session.call('set-enabled-false', { kind: 'lair-custom-skill-set-enabled', projectId, id: skillId, enabled: false }), 'set-enabled-false');
    const disabled = must(await session.call('list-disabled', { kind: 'lair-custom-skills-list', projectId }), 'list-disabled');
    assert.equal(disabled.skills[0].enabled, false);
    must(await session.call('set-enabled-true', { kind: 'lair-custom-skill-set-enabled', projectId, id: skillId, enabled: true }), 'set-enabled-true');
    states.push({ step: 'after-toggle', copies: copies() });

    // Reject duplicate sources, missing directories, missing SKILL.md, malformed inputs and missing project or registration IDs.
    const cases = [
      ['register-duplicate', { kind: 'lair-custom-skill-register', projectId, sourceFolder: source, engines: ['claude', 'codex'] }],
      ['register-missing-folder', { kind: 'lair-custom-skill-register', projectId, sourceFolder: missingFolder, engines: ['claude'] }],
      ['register-no-skill-md', { kind: 'lair-custom-skill-register', projectId, sourceFolder: noSkillMd, engines: ['claude'] }],
      ['register-empty-engines', { kind: 'lair-custom-skill-register', projectId, sourceFolder: source, engines: [] }],
      ['register-bad-engine', { kind: 'lair-custom-skill-register', projectId, sourceFolder: source, engines: ['grok'] }],
      ['register-empty-folder-path', { kind: 'lair-custom-skill-register', projectId, sourceFolder: '', engines: ['claude'] }],
      ['register-bad-project-id', { kind: 'lair-custom-skill-register', projectId: 'nope', sourceFolder: source, engines: ['claude'] }],
      ['register-missing-project', { kind: 'lair-custom-skill-register', projectId: MISSING, sourceFolder: source, engines: ['claude'] }],
      ['list-bad-project-id', { kind: 'lair-custom-skills-list', projectId: 'nope' }],
      ['list-missing-project', { kind: 'lair-custom-skills-list', projectId: MISSING }],
      ['set-enabled-missing-id', { kind: 'lair-custom-skill-set-enabled', projectId, id: MISSING, enabled: false }],
      ['set-enabled-bad-id', { kind: 'lair-custom-skill-set-enabled', projectId, id: 'nope', enabled: false }],
      ['set-enabled-not-boolean', { kind: 'lair-custom-skill-set-enabled', projectId, id: skillId, enabled: 'no' }],
      ['set-enabled-missing-project', { kind: 'lair-custom-skill-set-enabled', projectId: MISSING, id: skillId, enabled: false }],
      ['delete-missing-id', { kind: 'lair-custom-skill-delete', projectId, id: MISSING }],
      ['delete-bad-id', { kind: 'lair-custom-skill-delete', projectId, id: 'nope' }],
      ['delete-missing-project', { kind: 'lair-custom-skill-delete', projectId: MISSING, id: skillId }],
    ];
    for (const [label, request] of cases) await session.call(label, request);
    states.push({ step: 'after-rejections', copies: copies() });
    assert.equal(copies().claude.skill, SKILL_MD, '거절한 요청은 사본을 건드리지 않는다');

    // Unregistering removes unchanged copies, empties the list and omits copiesPreserved.
    const deleted = must(await session.call('delete', { kind: 'lair-custom-skill-delete', projectId, id: skillId }), 'delete');
    assert.deepStrictEqual(deleted.skills, []);
    assert.equal(deleted.copiesPreserved, undefined);
    must(await session.call('list-after-delete', { kind: 'lair-custom-skills-list', projectId }), 'list-after-delete');
    states.push({ step: 'after-delete', copies: copies() });
    assert.equal(copies().claude.folder, false);
    assert.equal(copies().codex.folder, false);

    // Unregistering retains the edited Claude copy and deletes the Codex copy.
    const again = must(await session.call('register-again', { kind: 'lair-custom-skill-register', projectId, sourceFolder: source, engines: ['claude', 'codex'] }), 'register-again');
    assert.equal(again.skills.length, 1);
    const secondId = again.skills[0].id;
    appendFileSync(join(copyOf('claude'), 'SKILL.md'), '\n사용자가 고친 줄\n');
    states.push({ step: 'after-edit', copies: copies() });
    const preserved = must(await session.call('delete-edited', { kind: 'lair-custom-skill-delete', projectId, id: secondId }), 'delete-edited');
    assert.equal(preserved.copiesPreserved, true);
    assert.deepStrictEqual(preserved.skills, []);
    states.push({ step: 'after-delete-edited', copies: copies() });
    assert.equal(copies().claude.folder, true);
    assert.equal(copies().codex.folder, false);
    must(await session.call('list-after-delete-edited', { kind: 'lair-custom-skills-list', projectId }), 'list-after-delete-edited');

    await session.close();
    session.assertTimes();
    checkBaseline('S3-skills-custom', { steps: session.steps, copies: session.normalizer.normalize(states, 'copies') });
  });
});
