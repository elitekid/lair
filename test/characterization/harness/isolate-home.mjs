// Pin backend os.homedir() to the isolated HOME to guard against platform differences in child process environment handling.
// Import this first in worker-entry.mjs so it runs before backend-worker.
import os from 'node:os';

const home = process.env.USERPROFILE && process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
if (home) os.homedir = () => home;
