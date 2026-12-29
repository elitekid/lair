// Load every native part of a packaged Mac app on the CPU it was built for. Run it with the app's own runtime:
//   ELECTRON_RUN_AS_NODE=1 <Lair.app>/Contents/MacOS/Lair scripts/check-mac-natives.cjs <Lair.app>
'use strict';
const { readdirSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

const dist = join(process.argv[2], 'Contents', 'Resources', 'app', 'dist');
const platform = `darwin-${process.arch}`;
const failures = [];
const check = async (name, run) => {
  try { await run(); console.log(`ok ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error.message}`); }
};

async function main() {
  const modules = readdirSync(join(dist, 'documents', 'native')).filter(file => file.endsWith(`-${platform}.node`));
  if (!modules.length) throw new Error(`no ${platform} modules in ${dist}`);
  for (const file of modules) await check(file, () => { require(join(dist, 'documents', 'native', file)); });
  await check('vision helper architecture', () => {
    const archs = execFileSync('/usr/bin/lipo', ['-archs', join(dist, 'documents', 'vision.node')], { encoding: 'utf8' }).trim().split(' ');
    if (!archs.includes(process.arch === 'x64' ? 'x86_64' : 'arm64')) throw new Error(archs.join(' '));
  });
  await check('computer use helper architecture', () => {
    for (const name of ['helper', 'permission']) {
      const archs = execFileSync('/usr/bin/lipo', ['-archs', join(dist, 'computer-use', name)], { encoding: 'utf8' }).trim().split(' ');
      if (!archs.includes(process.arch === 'x64' ? 'x86_64' : 'arm64')) throw new Error(`${name}: ${archs.join(' ')}`);
    }
  });
  await check('remote input (robotjs)', () => { require(join(dist, 'screen', 'native', platform, 'robotjs.node')); });
  await check('terminal (node-pty spawns a shell)', () => new Promise((resolve, reject) => {
    const child = require(join(dist, 'terminal', 'node_modules', 'node-pty')).spawn('/bin/sh', ['-c', 'echo lair-pty'], {});
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('no exit within 10s')); }, 10000);
    child.onData(data => { output += data; });
    child.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (exitCode === 0 && output.includes('lair-pty')) resolve();
      else reject(new Error(`exit ${exitCode}: ${output}`));
    });
  }));
  // The bundled voice activity model runs whisper.cpp's CPU code without downloading a speech model.
  await check('speech (whisper.cpp voice activity detection)', async () => {
    const speech = join(dist, 'speech');
    const [{ file }] = require(join(speech, 'native.json'));
    if (file !== `native/${platform}/index.node`) throw new Error(file);
    const { WhisperVadContext } = require(join(speech, file));
    const vad = await new WhisperVadContext({ filePath: join(speech, 'ggml-silero-v6.2.0.bin'), useGpu: false, nThreads: 1 });
    await vad.detectSpeechData(new ArrayBuffer(32000), {});
    await vad.release();
  });
}

main().then(() => process.exit(failures.length ? 1 : 0), error => { console.log(`FAIL ${error.message}`); process.exit(1); });
