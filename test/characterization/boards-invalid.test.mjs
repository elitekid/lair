// Reject invalid IDs, missing boards and cards, malformed inputs, oversized text, invalid images and board-attach errors without creating rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
// Hand-coded 1x1 PNG and WebP.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const WEBP = Uint8Array.from(Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'));
// PNG header with width above the 16384 limit.
const WIDE = PNG.slice();
new DataView(WIDE.buffer).setUint32(16, 20000);
const TEXT = { text: '글', x: 0, y: 0, w: 100, h: 100 };
const IMAGE = { original: PNG, thumb: null, pxW: 1, pxH: 1, source: 'file' };
const PLACE = { id: MISSING, x: 0, y: 0, w: 10, h: 10, z: 0, rev: 1 };

test('B3 잘못된 요청(보드)', async () => {
  await withSession(async session => {
    const cases = [
      // Read, create, rename, duplicate and delete.
      ['read-bad-id', { kind: 'board-read', boardId: 'nope' }],
      ['read-number-id', { kind: 'board-read', boardId: 7 }],
      ['read-missing-board', { kind: 'board-read', boardId: MISSING }],
      ['create-name-number', { kind: 'board-create', name: 5 }],
      ['create-name-blank', { kind: 'board-create', name: '   ' }],
      ['rename-bad-id', { kind: 'board-rename', boardId: 'nope', name: '이름' }],
      ['rename-missing-board', { kind: 'board-rename', boardId: MISSING, name: '이름' }],
      ['rename-name-blank', { kind: 'board-rename', boardId: MISSING, name: ' ' }],
      ['rename-name-number', { kind: 'board-rename', boardId: MISSING, name: 3 }],
      ['duplicate-bad-id', { kind: 'board-duplicate', boardId: 'nope' }],
      ['duplicate-missing-board', { kind: 'board-duplicate', boardId: MISSING }],
      ['delete-bad-id', { kind: 'board-delete', boardId: 'nope' }],
      ['delete-missing-board', { kind: 'board-delete', boardId: MISSING }],
      // Text cards.
      ['add-text-bad-id', { kind: 'board-add-text', boardId: 'nope', input: TEXT }],
      ['add-text-missing-board', { kind: 'board-add-text', boardId: MISSING, input: TEXT }],
      ['add-text-input-null', { kind: 'board-add-text', boardId: MISSING, input: null }],
      ['add-text-text-number', { kind: 'board-add-text', boardId: MISSING, input: { ...TEXT, text: 5 } }],
      ['add-text-too-long', { kind: 'board-add-text', boardId: MISSING, input: { ...TEXT, text: 'x'.repeat(20_001) } }],
      ['add-text-no-geometry', { kind: 'board-add-text', boardId: MISSING, input: { text: '글' } }],
      ['add-text-zero-width', { kind: 'board-add-text', boardId: MISSING, input: { ...TEXT, w: 0 } }],
      ['add-text-x-too-far', { kind: 'board-add-text', boardId: MISSING, input: { ...TEXT, x: 2_000_000 } }],
      ['save-text-bad-id', { kind: 'board-save-text', cardId: 'nope', text: '글' }],
      ['save-text-missing-card', { kind: 'board-save-text', cardId: MISSING, text: '글' }],
      ['save-text-number', { kind: 'board-save-text', cardId: MISSING, text: 5 }],
      ['save-text-too-long', { kind: 'board-save-text', cardId: MISSING, text: 'x'.repeat(20_001) }],
      // Image cards.
      ['add-image-bad-id', { kind: 'board-add-image', boardId: 'nope', input: IMAGE }],
      ['add-image-missing-board', { kind: 'board-add-image', boardId: MISSING, input: IMAGE }],
      ['add-image-input-null', { kind: 'board-add-image', boardId: MISSING, input: null }],
      ['add-image-original-missing', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: undefined } }],
      ['add-image-original-string', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: 'png' } }],
      ['add-image-original-empty', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: new Uint8Array(0) } }],
      ['add-image-not-png', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: new Uint8Array(64) } }],
      ['add-image-too-wide', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: WIDE } }],
      ['add-image-thumb-not-webp', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, thumb: PNG } }],
      ['add-image-bad-source', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, source: 'camera' } }],
      ['add-image-text-source', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, source: 'text' } }],
      ['add-image-bad-incoming-name', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: undefined, originalFile: '../x.png' } }],
      ['add-image-incoming-number', { kind: 'board-add-image', boardId: MISSING, input: { ...IMAGE, original: undefined, originalFile: 5 } }],
      ['set-thumb-bad-id', { kind: 'board-set-thumb', cardId: 'nope', version: 1, thumb: WEBP }],
      ['set-thumb-version-zero', { kind: 'board-set-thumb', cardId: MISSING, version: 0, thumb: WEBP }],
      ['set-thumb-version-string', { kind: 'board-set-thumb', cardId: MISSING, version: '1', thumb: WEBP }],
      ['set-thumb-not-webp', { kind: 'board-set-thumb', cardId: MISSING, version: 1, thumb: PNG }],
      ['set-thumb-missing-card', { kind: 'board-set-thumb', cardId: MISSING, version: 1, thumb: WEBP }],
      // Move, delete, restore and transfer between boards.
      ['move-bad-id', { kind: 'board-move', boardId: 'nope', cards: [PLACE] }],
      ['move-cards-not-array', { kind: 'board-move', boardId: MISSING, cards: 'all' }],
      ['move-item-null', { kind: 'board-move', boardId: MISSING, cards: [null] }],
      ['move-item-bad-id', { kind: 'board-move', boardId: MISSING, cards: [{ ...PLACE, id: 'nope' }] }],
      ['move-item-bad-geometry', { kind: 'board-move', boardId: MISSING, cards: [{ ...PLACE, w: 0 }] }],
      ['move-item-no-z', { kind: 'board-move', boardId: MISSING, cards: [{ id: MISSING, x: 0, y: 0, w: 10, h: 10, rev: 1 }] }],
      ['move-item-negative-rev', { kind: 'board-move', boardId: MISSING, cards: [{ ...PLACE, rev: -1 }] }],
      ['move-missing-board', { kind: 'board-move', boardId: MISSING, cards: [PLACE] }],
      ['delete-cards-bad-board', { kind: 'board-delete-cards', boardId: 'nope', cardIds: [MISSING] }],
      ['delete-cards-not-array', { kind: 'board-delete-cards', boardId: MISSING, cardIds: MISSING }],
      ['delete-cards-bad-card-id', { kind: 'board-delete-cards', boardId: MISSING, cardIds: ['nope'] }],
      ['delete-cards-missing-board', { kind: 'board-delete-cards', boardId: MISSING, cardIds: [OTHER] }],
      ['restore-cards-bad-board', { kind: 'board-restore-cards', boardId: 'nope', cardIds: [MISSING] }],
      ['restore-cards-bad-card-id', { kind: 'board-restore-cards', boardId: MISSING, cardIds: [5] }],
      ['restore-cards-missing-board', { kind: 'board-restore-cards', boardId: MISSING, cardIds: [OTHER] }],
      ['transfer-bad-from', { kind: 'board-transfer', fromBoardId: 'nope', toBoardId: OTHER, cardIds: [] }],
      ['transfer-bad-to', { kind: 'board-transfer', fromBoardId: MISSING, toBoardId: 'nope', cardIds: [] }],
      ['transfer-cards-not-array', { kind: 'board-transfer', fromBoardId: MISSING, toBoardId: OTHER, cardIds: null }],
      ['transfer-missing-boards', { kind: 'board-transfer', fromBoardId: MISSING, toBoardId: OTHER, cardIds: [] }],
      // Attach to a session (board-attach).
      ['attach-bad-session-id', { kind: 'board-attach', sessionId: 'nope', cardIds: [MISSING] }],
      ['attach-number-session-id', { kind: 'board-attach', sessionId: 7, cardIds: [MISSING] }],
      ['attach-missing-session', { kind: 'board-attach', sessionId: MISSING, cardIds: [OTHER] }],
    ];
    for (const [label, request] of cases) await session.call(label, request);
    const byLabel = Object.fromEntries(session.steps.map(step => [step.step, step.response]));
    assert.match(byLabel['add-text-too-long'].error, /20,000/);
    assert.equal(byLabel['read-missing-board'].error, undefined, '없는 보드 읽기는 오류가 아니다');
    assert.equal(byLabel['read-missing-board'].value, null);
    await session.close();
    const rows = session.dump(['boards', 'board_cards']);
    assert.deepStrictEqual(rows.boards, [], '잘못된 요청은 보드 행을 만들지 않는다');
    assert.deepStrictEqual(rows.board_cards, [], '잘못된 요청은 카드 행을 만들지 않는다');
    session.assertTimes();
    checkBaseline('B3-invalid', { steps: session.steps, rows });
  });
});
