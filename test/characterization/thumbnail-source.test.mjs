// Check thumbnail-source type, size and byte inclusion for workspace images, text and large images with bytes omitted, true or another value.
// Record only presence for variable paths, modification times and device IDs, plus byte lengths and fingerprints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('J2 썸네일 원본 확인', async () => {
  await withSession(async session => {
    const rows = [];
    const work = join(session.root, 'thumb-work');
    mkdirSync(work, { recursive: true });
    const folder = realpathSync(work);
    const set = await session.raw({ kind: 'set-workspace', path: folder });
    assert.equal(set.error, undefined, `set-workspace: ${set.error}`);
    writeFileSync(join(folder, 'small.png'), PNG);
    writeFileSync(join(folder, 'note.txt'), '그림이 아닌 글\n');
    // Pad a PNG header with zeros to exceed the 12 MiB limit.
    writeFileSync(join(folder, 'large.png'), Buffer.concat([PNG, Buffer.alloc(12 * 1024 * 1024 + 1 - PNG.length)]));

    const shape = response => {
      if (response.error !== undefined) return { error: response.error };
      const value = response.value;
      if (!value || typeof value !== 'object') return { value };
      return {
        media: value.media ?? null,
        size: value.size,
        path: typeof value.path === 'string',
        modified: typeof value.modified === 'string',
        file: typeof value.file === 'string',
        noBytes: value.noBytes ?? null,
        bytes: typeof value.bytes === 'string' ? { length: value.bytes.length, sha256: createHash('sha256').update(value.bytes).digest('hex').slice(0, 16) } : null,
        outside: value.outside ?? null,
      };
    };
    const cases = [
      ['png:no-flag', { workspacePath: join(folder, 'small.png') }, undefined],
      ['png:bytes-true', { workspacePath: join(folder, 'small.png') }, true],
      ['png:bytes-string', { workspacePath: join(folder, 'small.png') }, 'true'],
      ['png:bytes-one', { workspacePath: join(folder, 'small.png') }, 1],
      ['text:no-flag', { workspacePath: join(folder, 'note.txt') }, undefined],
      ['text:bytes-true', { workspacePath: join(folder, 'note.txt') }, true],
      ['large-png:no-flag', { workspacePath: join(folder, 'large.png') }, undefined],
      ['large-png:bytes-true', { workspacePath: join(folder, 'large.png') }, true],
      ['missing:bytes-true', { workspacePath: join(folder, 'none.png') }, true],
      ['bad-target:bytes-true', 'not-an-object', true],
    ];
    for (const [label, target, bytes] of cases) {
      const request = { kind: 'thumbnail-source', target, ...(bytes === undefined ? {} : { bytes }) };
      rows.push({ label, ...shape(await session.raw(request)) });
    }

    await session.close();
    const table = session.normalizer.normalize(rows, 'thumbnail-source');
    assert.equal(table.length, cases.length);
    checkBaseline('J2-thumbnail-source', { table });
  });
});
