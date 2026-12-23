// Set a workspace and create a session without running an engine. Check board-attach added, skipped and pending attachments for image, text and missing cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
// Hand-coded 1x1 PNG.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

test('B4 대화에 넣기', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    // Sessions require a workspace. Create one under the temporary root outside the isolated home.
    // Resolve the macOS /var symlink to /private/var to pass workspace validation.
    mkdirSync(join(session.root, 'work'));
    const work = realpathSync(join(session.root, 'work'));
    must(await session.raw({ kind: 'set-workspace', path: work }), 'set-workspace');
    const created = must(await session.raw({ kind: 'create-session', projectPath: work, engine: 'codex', model: 'char-model' }), 'create-session');
    const sessionId = created.session?.id;
    assert.equal(typeof sessionId, 'string');
    assert.deepStrictEqual(created.session.pendingAttachments ?? [], []);

    const board = must(await session.call('board-create', { kind: 'board-create', name: '첨부 보드' }), 'board-create');
    const image = must(await session.call('board-add-image', {
      kind: 'board-add-image', boardId: board.id, input: { original: PNG, thumb: null, pxW: 1, pxH: 1, source: 'file' },
    }), 'board-add-image');
    const text = must(await session.call('board-add-text', {
      kind: 'board-add-text', boardId: board.id, input: { text: '글 카드', x: 0, y: 0, w: 100, h: 100 },
    }), 'board-add-text');

    // The large snapshot contains many paths. Keep only pending attachment names, modes and sizes in the baseline.
    const brief = (value) => session.normalizer.normalize({
      added: value.added,
      skipped: value.skipped,
      pending: (value.snapshot?.session?.pendingAttachments ?? []).map(item => ({ id: item.id, name: item.name, mode: item.mode, size: item.size })),
    }, 'attach');
    const attached = [];
    // Attach image cards, silently skip text cards and report absent cards as missing.
    const first = must(await session.raw({ kind: 'board-attach', sessionId, cardIds: [image.id, text.id, MISSING] }), 'board-attach');
    assert.equal(first.added.length, 1);
    attached.push({ step: 'attach-image-text-missing', ...brief(first) });
    // Reattaching a card adds another pending attachment named by chip position.
    const again = must(await session.raw({ kind: 'board-attach', sessionId, cardIds: [image.id] }), 'board-attach-again');
    assert.equal(again.added.length, 1);
    attached.push({ step: 'attach-image-again', ...brief(again) });
    // Text cards alone leave the attachment count unchanged.
    const only = must(await session.raw({ kind: 'board-attach', sessionId, cardIds: [text.id] }), 'board-attach-text-only');
    assert.equal(only.added.length, 0);
    attached.push({ step: 'attach-text-only', ...brief(only) });

    await session.close();
    const rows = session.dump(['boards', 'board_cards']);
    session.assertTimes();
    checkBaseline('B4-attach', { steps: session.steps, attached, rows });
  });
});
