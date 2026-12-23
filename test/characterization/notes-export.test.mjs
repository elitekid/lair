// Check note-export-info filenames for titles, special characters and missing titles, export-note responses and contents, and invalid paths, missing notes and overwrite refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';

const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

test('N7 메모 내보내기', async () => {
  await withSession(async session => {
    const must = (response, label) => {
      assert.equal(response.error, undefined, `${label}: ${response.error}`);
      return response.value;
    };
    const titled = must(await session.call('save-titled', { kind: 'note-save', id: null, body: '내보낼 제목\n둘째 줄 본문\n', expectedRevision: 0 }), 'save-titled');
    const unsafe = must(await session.call('save-unsafe-title', { kind: 'note-save', id: null, body: '보고서: 1/2 "초안"\n본문', expectedRevision: 0 }), 'save-unsafe-title');
    const untitled = must(await session.call('save-untitled', { kind: 'note-save', id: null, body: '  \n\n', expectedRevision: 0 }), 'save-untitled');

    const titledInfo = must(await session.call('info-titled', { kind: 'note-export-info', id: titled.id }), 'info-titled');
    assert.equal(titledInfo.name, '내보낼 제목.md');
    await session.call('info-unsafe-title', { kind: 'note-export-info', id: unsafe.id });
    // Untitled filenames include today's date. Check only the format and omit them from the baseline.
    const untitledInfo = must(await session.raw({ kind: 'note-export-info', id: untitled.id }), 'info-untitled');
    assert.match(untitledInfo.name, /^note-\d{4}-\d{2}-\d{2}\.md$/);

    // Save a new file in an existing directory under the temporary root.
    // Export checks the real directory path, so resolve the macOS temporary directory symlink (/var to /private/var).
    mkdirSync(join(session.root, 'exports'));
    const folder = realpathSync(join(session.root, 'exports'));
    const destination = join(folder, titledInfo.name);
    const exported = must(await session.call('export-titled', { kind: 'export-note', id: titled.id, destination }), 'export-titled');
    assert.equal(readFileSync(destination, 'utf8'), '내보낼 제목\n둘째 줄 본문\n');
    assert.equal(exported.size, Buffer.byteLength('내보낼 제목\n둘째 줄 본문\n', 'utf8'));
    // Export the whitespace-only body of an untitled note verbatim.
    const blankPath = join(folder, 'blank.md');
    await session.call('export-untitled', { kind: 'export-note', id: untitled.id, destination: blankPath });
    assert.equal(readFileSync(blankPath, 'utf8'), '  \n\n');

    const cases = [
      ['info-missing-id', { kind: 'note-export-info', id: MISSING }],
      ['info-empty-id', { kind: 'note-export-info', id: '' }],
      ['info-number-id', { kind: 'note-export-info', id: 7 }],
      ['export-missing-id', { kind: 'export-note', id: MISSING, destination }],
      ['export-relative-destination', { kind: 'export-note', id: titled.id, destination: 'exports/relative.md' }],
      ['export-number-destination', { kind: 'export-note', id: titled.id, destination: 5 }],
      ['export-empty-destination', { kind: 'export-note', id: titled.id, destination: '' }],
      ['export-existing-destination', { kind: 'export-note', id: titled.id, destination }],
      ['export-missing-folder', { kind: 'export-note', id: titled.id, destination: join(session.root, 'no-such-folder', 'memo.md') }],
    ];
    for (const [label, request] of cases) await session.call(label, request);

    await session.close();
    const rows = session.dump(['notes']);
    assert.equal(rows.notes.length, 3, '내보내기는 메모 행을 늘리거나 바꾸지 않는다');
    session.assertTimes();
    checkBaseline('N7-export', { steps: session.steps, rows });
  });
});
