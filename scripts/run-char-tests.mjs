// npm run test:char [-- <scenario file>...] builds bundles and runs scenarios with node --test.
import { spawnSync } from 'node:child_process';

// The installed app's shell inherits settings such as LAIR_NEXT_DATA_DIR. Pass only LAIR_CHAR_* app settings to scenarios.
for (const name of Object.keys(process.env)) if (name.startsWith('LAIR_') && !name.startsWith('LAIR_CHAR_')) delete process.env[name];
const run = (args) => spawnSync(process.execPath, args, { stdio: 'inherit' });

const built = run(['scripts/build-char-harness.mjs']);
if (built.status !== 0) process.exit(built.status ?? 1);

const files = process.argv.slice(2);
// Run independent scenarios serially to avoid timing and temporary directory conflicts.
const tested = run(['--test', '--test-concurrency=1', ...(files.length ? files : ['test/characterization/*.test.mjs'])]);
process.exit(tested.status ?? 1);
