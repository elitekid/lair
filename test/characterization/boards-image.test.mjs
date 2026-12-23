// Check board-add-image with and without thumbnails, board-set-thumb responses, board-read, board_cards rows and image file existence and sizes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

// Hand-coded 1x1 PNG and WebP. boards.ts checks only PNG signature and IHDR and the RIFF…WEBP header.
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const WEBP = Uint8Array.from(Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'));

test('B2 보드 그림 카드', async () => {
  await withSession(async session => {
    // Mutations omit board updatedAt until board-read. Measure that read's timestamps from scenario start.
    const since = Date.now();
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const board = must(await session.call('board-create', { kind: 'board-create', name: '그림 보드' }), 'board-create');

    // Add without a thumbnail and let the renderer save it later.
    const plain = must(await session.call('board-add-image', {
      kind: 'board-add-image', boardId: board.id, input: { original: PNG, thumb: null, pxW: 1, pxH: 1, source: 'file' },
    }), 'board-add-image');
    assert.equal(plain.kind, 'image');
    assert.equal(plain.hasThumb, false);
    assert.equal(plain.bytes, PNG.byteLength);
    const withThumb = must(await session.call('board-set-thumb', { kind: 'board-set-thumb', cardId: plain.id, version: plain.version, thumb: WEBP }), 'board-set-thumb');
    assert.equal(withThumb.hasThumb, true);
    // Return the current card unchanged if a thumbnail exists.
    await session.call('board-set-thumb-again', { kind: 'board-set-thumb', cardId: plain.id, version: plain.version, thumb: WEBP });
    // Return the current card unchanged on version mismatch.
    await session.call('board-set-thumb-other-version', { kind: 'board-set-thumb', cardId: plain.id, version: 2, thumb: WEBP });

    // Supply thumbnail, position and size together.
    const full = must(await session.call('board-add-image-with-thumb', {
      kind: 'board-add-image', boardId: board.id,
      input: { original: PNG, thumb: WEBP, pxW: 1, pxH: 1, source: 'paste', x: 50, y: 60, w: 120, h: 120 },
    }), 'board-add-image-with-thumb');
    assert.equal(full.hasThumb, true);
    await session.call('board-read', { kind: 'board-read', boardId: board.id }, { since });

    // Images live under <data directory>/boards/<card ID>/ as <version>-original.png and <version>-thumb.webp.
    const files = {};
    for (const [label, card] of [['plain', plain], ['full', full]]) {
      for (const name of [`${card.version}-original.png`, `${card.version}-thumb.webp`]) {
        const path = join(session.directory, 'boards', card.id, name);
        files[`${label}/${session.normalizer.text(name)}`] = existsSync(path) ? { exists: true, size: statSync(path).size } : { exists: false };
      }
    }
    assert.deepStrictEqual(files['plain/1-original.png'], { exists: true, size: PNG.byteLength });
    assert.deepStrictEqual(files['plain/1-thumb.webp'], { exists: true, size: WEBP.byteLength });

    await session.close();
    const rows = session.dump(['boards', 'board_cards']);
    session.assertTimes();
    checkBaseline('B2-image', { steps: session.steps, files, rows });
  });
});
