// Use a full-access device to record server responses and backend kinds for picking, backups, restore inspection, import, last restore, note events and exports, version copies and ten board events.
// Use only dist/char/gate-entry.cjs and the backend worker port. Check shapes of download IDs, backup directory names and timestamps outside the baseline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBaseline, withSession } from './harness/scenario.mjs';
import { createGateHarness, DEVICES } from './harness/gate.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MISSING_SESSION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const MISSING_NOTE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEVICE = 'full';

test('G2 서버판 원격 채널 표', async () => {
  await withSession(async session => {
    const gate = createGateHarness({ backend: { request: session.raw }, dataDirectory: session.directory, events: true });
    const deviceId = DEVICES[DEVICE].deviceId;
    const rows = [];
    // Collect baseline fields and stable values in extra. Include events only for asEvents.
    const record = (label, outcome, extra = {}, { asEvents = false } = {}) => {
      const { value: _value, events, ...rest } = outcome;
      rows.push({ label, ...rest, ...(asEvents ? { events } : {}), ...extra });
    };
    const call = (channel, args) => gate.call(DEVICE, channel, args, { value: true });
    const pick = async (path, purpose) => {
      const outcome = await call('remote:pick', [{ path, purpose }]);
      assert.equal(outcome.ok, true, `pick ${purpose}: ${outcome.error}`);
      assert.equal(outcome.value, path, '고른 경로는 realpath 한 절대 경로로 돌아온다');
      return outcome;
    };
    const folderMaker = (name) => {
      mkdirSync(join(session.root, name), { recursive: true });
      return realpathSync(join(session.root, name));
    };
    const downloadFolders = () => {
      const dir = join(session.directory, 'remote', 'downloads', deviceId);
      return existsSync(dir) ? readdirSync(dir).length : 0;
    };
    const keys = (value) => Object.keys(value ?? {}).sort();

    // --- Picking ---
    const pickDest = folderMaker('pick-backup-dest');
    record('pick:backup', await pick(pickDest, 'backup'));
    // Selections cannot be cleared, so test backup rejection before selecting the backup location.
    // The earlier pick uses a different path and does not affect this rejection.
    const unpickedDest = folderMaker('unpicked-backup-dest');

    // --- remote:backup ---
    record('backup:not-picked', await call('remote:backup', [{ path: unpickedDest }]));
    const backupOutcome = await call('remote:backup', [{ path: pickDest }]);
    assert.equal(backupOutcome.ok, true, `backup: ${backupOutcome.error}`);
    record('backup:picked', backupOutcome, {
      integrity: backupOutcome.value.integrity, matchesSource: backupOutcome.value.matchesSource, valueKeys: keys(backupOutcome.value),
    });
    const backupFolder = realpathSync(backupOutcome.value.path);

    // --- remote:restore-inspect ---
    record('restore-inspect:not-picked', await call('remote:restore-inspect', [{ path: backupFolder }]));
    const dataFolder = realpathSync(session.directory);
    record('pick:restore-data-folder', await pick(dataFolder, 'restore'));
    record('restore-inspect:inside-data-folder', await call('remote:restore-inspect', [{ path: dataFolder }]));
    record('pick:restore-backup-folder', await pick(backupFolder, 'restore'));
    const inspectOutcome = await call('remote:restore-inspect', [{ path: backupFolder }]);
    assert.equal(inspectOutcome.ok, true, `restore-inspect: ${inspectOutcome.error}`);
    record('restore-inspect:backup-folder', inspectOutcome, {
      currentSessions: inspectOutcome.value.currentSessions, backupKeys: keys(inspectOutcome.value.backup), valueKeys: keys(inspectOutcome.value),
    });

    // --- remote:import-inspect / remote:import-run ---
    const importFolder = folderMaker('import-empty');
    const uploadsFolder = folderMaker('import-uploads-unpicked');
    record('import-inspect:not-picked', await call('remote:import-inspect', [{ folder: importFolder }]));
    record('import-run:not-confirmed', await call('remote:import-run', [{ folder: importFolder }]));
    record('import-run:confirmed-not-picked', await call('remote:import-run', [{ folder: importFolder, confirmed: true }]));
    record('pick:import-folder', await pick(importFolder, 'import'));
    record('import-inspect:uploads-not-picked', await call('remote:import-inspect', [{ folder: importFolder, uploads: uploadsFolder }]));
    record('import-run:uploads-not-picked', await call('remote:import-run', [{ folder: importFolder, uploads: uploadsFolder, confirmed: true }]));
    const importInspect = await call('remote:import-inspect', [{ folder: importFolder }]);
    // Record the backend error without a workspace or the result keys when one exists.
    record('import-inspect:empty-folder', importInspect, importInspect.ok ? { valueKeys: keys(importInspect.value) } : {});

    // --- remote:last-restore ---
    const lastRestoreFile = join(session.directory, 'remote', 'last-restore.json');
    mkdirSync(join(session.directory, 'remote'), { recursive: true });
    record('last-restore:no-file', await call('remote:last-restore', []));
    const at = new Date().toISOString();
    writeFileSync(lastRestoreFile, JSON.stringify({ ok: true, message: '복원 시험', at, id: '시험-번호' }));
    const fresh = await call('remote:last-restore', []);
    record('last-restore:fresh', fresh, { atSameAsWritten: fresh.value?.at === at, value: { ...fresh.value, at: undefined } });
    writeFileSync(lastRestoreFile, JSON.stringify({ ok: true, message: '복원 시험', at: new Date(Date.now() - 2 * 86_400_000).toISOString(), id: '시험-번호' }));
    record('last-restore:two-days-old', await call('remote:last-restore', []));
    writeFileSync(lastRestoreFile, '{ 깨진 json');
    record('last-restore:broken-json', await call('remote:last-restore', []));
    writeFileSync(lastRestoreFile, JSON.stringify({ ok: true, message: '복원 시험', at: new Date().toISOString() }));
    const noId = await call('remote:last-restore', []);
    record('last-restore:no-id', noId, { hasIdKey: Object.hasOwn(noId.value ?? {}, 'id'), valueKeys: keys(noId.value) });

    // --- Restore leftovers ---
    const leftovers = await call('lair:list-restore-leftovers', []);
    record('restore-leftovers:list', leftovers, { value: leftovers.value });
    record('restore-leftovers:remove-missing', await call('lair:remove-restore-leftover', ['없는-이름']));

    // --- Save, export and delete notes ---
    const body = '내보낼 메모 제목\n둘째 줄 본문\n';
    const saved = await call('lair:note-save', [null, body, 0]);
    assert.equal(saved.ok, true, `note-save: ${saved.error}`);
    record('note-save', saved, {}, { asEvents: true });
    const noteId = saved.value.id;
    assert.equal(saved.events.length, 1);
    assert.equal(saved.events[0].channel, 'lair:notes-changed');
    assert.equal(saved.events[0].except, deviceId);

    const foldersBeforeNote = downloadFolders();
    const exported = await call('remote:export-note', [noteId]);
    assert.equal(exported.ok, true, `export-note: ${exported.error}`);
    assert.match(exported.value.downloadId, UUID);
    const exportedFile = join(session.directory, 'remote', 'downloads', deviceId, exported.value.downloadId, exported.value.name);
    const fileExists = existsSync(exportedFile);
    assert.equal(fileExists, true, '내보낸 파일이 기기별 내려받기 폴더에 있어야 한다');
    const contentMatches = readFileSync(exportedFile, 'utf8') === body;
    assert.equal(contentMatches, true);
    assert.equal(downloadFolders(), foldersBeforeNote + 1);
    record('export-note', exported, { name: exported.value.name, size: exported.value.size, valueKeys: keys(exported.value), fileExists, contentMatches });

    const foldersBeforeMissingNote = downloadFolders();
    const missingNote = await call('remote:export-note', [MISSING_NOTE]);
    assert.equal(missingNote.ok, false);
    record('export-note:missing', missingNote, { foldersUnchanged: downloadFolders() === foldersBeforeMissingNote });
    assert.equal(downloadFolders(), foldersBeforeMissingNote);

    const deleted = await call('lair:note-delete', [noteId]);
    record('note-delete', deleted, {}, { asEvents: true });
    assert.equal(deleted.events.length, 1);

    // --- Session export and version copies ---
    const foldersBeforeSession = downloadFolders();
    const missingSession = await call('remote:export-session', [MISSING_SESSION]);
    assert.equal(missingSession.ok, false);
    record('export-session:missing', missingSession, { foldersUnchanged: downloadFolders() === foldersBeforeSession });
    assert.equal(downloadFolders(), foldersBeforeSession);

    record('version-copy:empty-request', await call('remote:version-copy', [{}]));
    const versionFolder = folderMaker('version-copy-project');
    record('version-copy:unknown-version', await call('remote:version-copy', [{ folder: versionFolder, path: 'a.txt', id: '없는' }]));

    // --- Call all ten board mutation channels in normal order and record events per call ---
    const must = (outcome, label) => { assert.equal(outcome.ok, true, `${label}: ${outcome.error}`); return outcome; };
    const board = async (label, channel, args) => {
      const outcome = must(await call(channel, args), label);
      record(label, outcome, {}, { asEvents: true });
      return outcome.value;
    };
    const main = await board('board-create:main', 'lair:board-create', ['첫 보드']);
    const other = await board('board-create:other', 'lair:board-create', ['둘째 보드']);
    await board('board-rename', 'lair:board-rename', [main.id, '이름 바꾼 보드']);
    const first = await board('board-add-text:first', 'lair:board-add-text', [main.id, { text: '첫 글 카드', x: 10, y: 20, w: 200, h: 100 }]);
    const second = await board('board-add-text:second', 'lair:board-add-text', [main.id, { text: '둘째 글 카드', x: 30, y: 40, w: 150, h: 80 }]);
    await board('board-save-text', 'lair:board-save-text', [first.id, '고친 글 카드']);
    // The second card has a matching rev and applies. The first has a stale rev and conflicts.
    const moved = await board('board-move', 'lair:board-move', [main.id, [
      { id: second.id, x: 300, y: 310, w: 160, h: 90, z: 5, rev: second.rev },
      { id: first.id, x: 1, y: 2, w: 100, h: 50, z: 1, rev: 99 },
    ]]);
    assert.equal(moved.applied.length, 1);
    assert.equal(moved.conflicts.length, 1);
    await board('board-delete-cards', 'lair:board-delete-cards', [main.id, [second.id]]);
    await board('board-restore-cards', 'lair:board-restore-cards', [main.id, [second.id]]);
    await board('board-duplicate', 'lair:board-duplicate', [main.id]);
    await board('board-transfer', 'lair:board-transfer', [main.id, other.id, [first.id]]);
    await board('board-delete', 'lair:board-delete', [other.id]);

    await session.close();
    // Some rows omit values. Normalize only errors, backend reachability and events using UUID aliases in encounter order, <t> for times and temporary path placeholders.
    const table = session.normalizer.normalize(rows, 'remote-channels');
    assert.ok(table.length > 40);
    checkBaseline('G2-remote-channels', { table });
  });
});
