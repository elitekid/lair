// Check responses and boards and board_cards rows for empty listing, creation, renaming, text card creation, reading, saving, moving, deletion, restoration, duplication, cross-board moves and board deletion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

test('B1 보드 기본 흐름', async () => {
  await withSession(async session => {
    // Mutations omit board updatedAt until the next read. Measure read timestamps from scenario start.
    const since = Date.now();
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };

    // Listing an empty collection creates the first numbered board.
    const first = must(await session.call('boards-list-empty', { kind: 'boards-list' }), 'boards-list-empty');
    assert.equal(first.length, 1);
    assert.equal(first[0].name, '보드 1');

    const main = must(await session.call('board-create-named', { kind: 'board-create', name: '첫 보드' }), 'board-create-named');
    const other = must(await session.call('board-create-default', { kind: 'board-create' }), 'board-create-default');
    await session.call('boards-list-after-create', { kind: 'boards-list' }, { since });
    must(await session.call('board-rename', { kind: 'board-rename', boardId: main.id, name: '이름 바꾼 보드' }), 'board-rename');

    const card = must(await session.call('board-add-text', {
      kind: 'board-add-text', boardId: main.id, input: { text: '첫 글 카드', x: 10, y: 20, w: 200, h: 100 },
    }), 'board-add-text');
    assert.equal(card.kind, 'text');
    assert.equal(card.rev, 1);
    const second = must(await session.call('board-add-text-2', {
      kind: 'board-add-text', boardId: main.id, input: { text: '둘째 글 카드', x: 30, y: 40, w: 150, h: 80 },
    }), 'board-add-text-2');
    must(await session.call('board-read-after-add', { kind: 'board-read', boardId: main.id }, { since }), 'board-read-after-add');

    const saved = must(await session.call('board-save-text', { kind: 'board-save-text', cardId: card.id, text: '고친 글 카드' }), 'board-save-text');
    assert.equal(saved.text, '고친 글 카드');
    const moved = must(await session.call('board-move', {
      kind: 'board-move', boardId: main.id,
      cards: [{ id: second.id, x: 300, y: 310, w: 160, h: 90, z: 5, rev: second.rev }],
    }), 'board-move');
    assert.equal(moved.applied.length, 1);
    await session.call('board-read-after-move', { kind: 'board-read', boardId: main.id }, { since });

    must(await session.call('board-delete-cards', { kind: 'board-delete-cards', boardId: main.id, cardIds: [second.id] }), 'board-delete-cards');
    await session.call('board-read-after-delete-cards', { kind: 'board-read', boardId: main.id }, { since });
    must(await session.call('board-restore-cards', { kind: 'board-restore-cards', boardId: main.id, cardIds: [second.id] }), 'board-restore-cards');

    must(await session.call('board-duplicate', { kind: 'board-duplicate', boardId: main.id }), 'board-duplicate');
    const listed = must(await session.call('boards-list-after-duplicate', { kind: 'boards-list' }, { since }), 'boards-list-after-duplicate');
    const copy = listed.find(board => board.name === '이름 바꾼 보드 복사본');
    assert.ok(copy, '복제한 보드가 목록에 있어야 한다');

    must(await session.call('board-transfer', { kind: 'board-transfer', fromBoardId: main.id, toBoardId: other.id, cardIds: [card.id] }), 'board-transfer');
    await session.call('board-read-transfer-target', { kind: 'board-read', boardId: other.id }, { since });
    // Unseen duplicate card IDs get aliases in random UUID dump order. Read before deletion to fix aliases in response order.
    await session.call('board-read-copy', { kind: 'board-read', boardId: copy.id }, { since });
    must(await session.call('board-delete-copy', { kind: 'board-delete', boardId: copy.id }), 'board-delete-copy');
    await session.call('boards-list-final', { kind: 'boards-list' }, { since });

    await session.close();
    const rows = session.dump(['boards', 'board_cards']);
    session.assertTimes();
    checkBaseline('B1-basic', { steps: session.steps, rows });
  });
});
