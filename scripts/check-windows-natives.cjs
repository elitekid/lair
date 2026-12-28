// Load every native part of a packaged Windows app on the CPU it was built for. Run it with the app's own runtime:
//   ELECTRON_RUN_AS_NODE=1 <install folder>/Lair.exe scripts/check-windows-natives.cjs <install folder> <x64|arm64>
'use strict';
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const [, , folder, arch] = process.argv;
const dist = join(folder, 'resources', 'app', 'dist');
const platform = `win32-${arch}`;
const failures = [];
const check = async (name, run) => {
  try { await run(); console.log(`ok ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error.message}`); }
};

async function main() {
  // An x64 app would also start on ARM64 Windows under emulation, so require the runtime itself to match.
  if (process.arch !== arch) throw new Error(`the app runtime is ${process.arch}, not ${arch}`);
  const modules = readdirSync(join(dist, 'documents', 'native')).filter(file => file.endsWith(`-${platform}.node`));
  if (!modules.length) throw new Error(`no ${platform} modules in ${dist}`);
  for (const file of modules) await check(file, () => { require(join(dist, 'documents', 'native', file)); });
  await check('remote input (robotjs)', () => { require(join(dist, 'screen', 'native', platform, 'robotjs.node')); });
  await check('terminal (node-pty spawns a shell)', () => new Promise((resolve, reject) => {
    const child = require(join(dist, 'terminal', 'node_modules', 'node-pty')).spawn('cmd.exe', ['/d', '/c', 'echo lair-pty'], {});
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
  await check('speech (whisper.cpp voice activity detection on the CPU build)', async () => {
    const speech = join(dist, 'speech');
    const file = require(join(speech, 'native.json')).find(entry => !entry.vulkan)?.file;
    if (file !== `native/${platform}/index.node`) throw new Error(`CPU build missing: ${file}`);
    const { WhisperVadContext } = require(join(speech, file));
    const vad = await new WhisperVadContext({ filePath: join(speech, 'ggml-silero-v6.2.0.bin'), useGpu: false, nThreads: 1 });
    await vad.detectSpeechData(new ArrayBuffer(32000), {});
    await vad.release();
  });
}

main().then(() => process.exit(failures.length ? 1 : 0), error => { console.log(`FAIL ${error.message}`); process.exit(1); });
