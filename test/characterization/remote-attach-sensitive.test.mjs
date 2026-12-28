// remote:attach-pc-files may attach picked files from outside the work folder, but never from a sensitive location.
// Bundle the desktop channel alone and record what reaches the import step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

test('remote:attach-pc-files refuses sensitive locations', async () => {
  const base = mkdtempSync(join(tmpdir(), 'lair-attach-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    const home = join(base, 'home');
    const dataDirectory = join(base, 'data');
    for (const dir of [join(home, '.ssh'), join(home, 'notes'), join(dataDirectory, 'secrets')]) mkdirSync(dir, { recursive: true });
    const plain = join(home, 'notes', 'a.txt');
    const key = join(home, '.ssh', 'id_test');
    const secret = join(dataDirectory, 'secrets', 'token');
    for (const file of [plain, key, secret]) writeFileSync(file, 'x\n');
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    // The bundle must sit under the repository so that external packages resolve.
    const outfile = resolve('dist/char/remote-pc.cjs');
    await build({ entryPoints: ['src/desktop/remote-pc.ts'], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'original-fs'], logLevel: 'warning' });
    const { createPcChannels } = createRequire(import.meta.url)(outfile);
    const imported = [];
    const channels = createPcChannels({
      dataDirectory,
      log: () => {},
      picked: () => true,
      remoteTempMark: () => undefined,
      assertRemoteRegistryContext: () => {},
      importFiles: async (_sessionId, paths) => { imported.push(...paths); },
    });
    const origin = { kind: 'remote', deviceName: 'test', ctx: {}, accept: () => {} };
    const attach = paths => channels['remote:attach-pc-files'].run(origin, [{ sessionId: 's', paths }]);

    const refused = [[key], [secret], [plain, key]];
    // Creating file links needs extra rights on Windows.
    if (process.platform !== 'win32') {
      const link = join(home, 'notes', 'link');
      symlinkSync(key, link);
      refused.push([link]);
    }
    // The data volume spelling names the same file, and realpath does not fold it away.
    if (process.platform === 'darwin') refused.push([join('/System/Volumes/Data', realpathSync(key))]);
    for (const paths of refused) await assert.rejects(attach(paths), { i18n: { key: 'wireWork.fileNote.sensitiveOpen' } });
    assert.deepEqual(imported, []);

    await attach([plain]);
    assert.deepEqual(imported, [plain]);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});
