/**
 * When launched from another agent's shell (the production Lair launcher, Claude Code or Codex),
 * the app passes the session environment on to its engines, terminals and delegated commands.
 * - CLAUDE_CONFIG_DIR and CODEX_HOME make the default account use the session's credentials instead of the local login.
 * - Launcher variables such as LAIR_DELEGATION_LEASE_FILE route engine calls to deleg-do through production reservations.
 * Clean up once at startup. Remove account paths only with a session marker to preserve deliberate overrides.
 * An inherited agent profile (engine-homes or participant-homes) as HOME affects the entire app.
 * Restore the real home and remove entries under the profile from PATH and XDG variables.
 * Detect profiles by path alone so this works across agents and launchers regardless of session markers.
 * Prefer LAIR_PROFILE_HOST_HOME from the launcher, then os.userInfo. Skip restoration if neither is usable.
 * On Windows, restore USERPROFILE and HOME separately and rebase APPDATA and LOCALAPPDATA if under the old profile.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Variables unique to other agent sessions. These names do not overlap with variables the app sets itself. */
const SESSION_ONLY = /^(CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|SESSION_ATTENDED|CHILD_SESSION|MESSAGING_SOCKET|MESSAGING_TOKEN|EXECPATH|SILENT_TURN_REMINDER_TEXT|DISABLE_BACKGROUND_TASKS|SSE_PORT)|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CODEX_THREAD_ID|CODEX_SANDBOX(_NETWORK_DISABLED)?)$/;
/** Production Lair launcher and delegation variables. Excludes this app's LAIR_NEXT_*, LAIR_SERVICE and LAIR_LAUNCH_AGENT. */
const LAIR_RUNNER = /^LAIR_(DELEG(_|ATION_|ATE_)|SESSION_(ID|GUEST|RUNNER)$|PARENT_SESSION_ID$|RUNNER_|PROGRESS_FILE$|SUBPROCESS$|PROFILE_HOST_HOME$)/;

/** These path segments identify an agent profile and rule it out as the real home. */
const PROFILE_HOME_PART = /(^|[\\/])(engine-homes|participant-homes)([\\/]|$)/;
const XDG_KEYS = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];

function isWindows(): boolean {
  return process.platform === 'win32';
}

function normalizeDir(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/, '');
  return isWindows() ? resolved.toLowerCase() : resolved;
}

/** Check whether child equals parent or lies beneath it, respecting path separator boundaries. */
function isUnder(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const c = normalizeDir(child);
  const p = normalizeDir(parent);
  if (!p) return false;
  return c === p || c.startsWith(p + path.sep);
}

function realDirectory(value: string | undefined, currentHome: string): string | null {
  if (!value || !path.isAbsolute(value) || PROFILE_HOME_PART.test(value)) return null;
  if (normalizeDir(value) === normalizeDir(currentHome)) return null;
  // Reject / and drive roots to prevent a bad value from making the entire app use the filesystem root as home.
  if (normalizeDir(value) === normalizeDir(path.parse(path.resolve(value)).root)) return null;
  try {
    return fs.statSync(value).isDirectory() ? value : null;
  } catch {
    return null;
  }
}

function osUserHome(): string | undefined {
  try {
    return os.userInfo().homedir;
  } catch {
    return undefined;
  }
}

/** Report removed variable names without values and flag any HOME or PATH corrections. */
export function dropInheritedAgentEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const claudeSession = Boolean(env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_SESSION_ID);
  const codexSession = Boolean(env.CODEX_THREAD_ID || env.CODEX_SANDBOX);
  const lairRunner = Boolean(env.LAIR_SESSION_RUNNER || env.LAIR_DELEGATION_LEASE_FILE || env.LAIR_RUNNER_SESSION_FILE);
  // Save the home override before clearing the environment variables.
  const win = isWindows();
  const oldHome = env.HOME;
  const oldProfile = env.USERPROFILE;
  const hostHome = env.LAIR_PROFILE_HOST_HOME;
  const codexHome = env.CODEX_HOME;
  const claudeConfig = env.CLAUDE_CONFIG_DIR;
  const dropped: string[] = [];
  for (const key of Object.keys(env)) {
    const accountDir = (key === 'CLAUDE_CONFIG_DIR' && (claudeSession || lairRunner)) || (key === 'CODEX_HOME' && (codexSession || lairRunner));
    if (accountDir || SESSION_ONLY.test(key) || LAIR_RUNNER.test(key)) {
      delete env[key];
      dropped.push(key);
    }
  }
  const sorted = dropped.sort();
  const marks: string[] = [];
  // Look for agent profile segments in HOME and, separately on Windows, USERPROFILE.
  const fakeProfile = win && oldProfile && PROFILE_HOME_PART.test(oldProfile) ? oldProfile : undefined;
  const fakeHome = oldHome && PROFILE_HOME_PART.test(oldHome) ? oldHome : undefined;
  const currentHome = fakeProfile ?? fakeHome;
  if (currentHome) {
    // Prefer the launcher's home hint, then the OS account. Leave home unchanged if both are unusable.
    const real = realDirectory(hostHome, currentHome) ?? realDirectory(osUserHome(), currentHome);
    if (!real) {
      marks.push('HOME(되돌리지 못함)');
    } else {
      const fakeHomes = [fakeHome, fakeProfile].filter((value): value is string => Boolean(value));
      const droppedDirs = [...fakeHomes, claudeSession || lairRunner ? claudeConfig : undefined, codexSession || lairRunner ? codexHome : undefined]
        .filter((value): value is string => Boolean(value));
      if (fakeHome) env.HOME = real;
      if (fakeProfile) env.USERPROFILE = real;
      marks.push('HOME(진짜 홈으로)');
      if (win) {
        // Replace only the old profile prefix in app data paths, and only when the new directory exists.
        for (const key of ['APPDATA', 'LOCALAPPDATA']) {
          const value = env[key];
          const base = value ? fakeHomes.find(dir => isUnder(value, dir)) : undefined;
          if (!value || !base) continue;
          const moved = path.join(real, path.relative(base, value));
          try {
            if (fs.statSync(moved).isDirectory()) {
              env[key] = moved;
              marks.push(key);
            }
          } catch {
            // Preserve the value if the directory is missing under the real home.
          }
        }
      }
      // Even without a session marker, clear account paths under the old profile. Overrides under the real home never reach this branch.
      for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
        const value = env[key];
        if (value && fakeHomes.some(dir => isUnder(value, dir))) {
          delete env[key];
          marks.push(key);
        }
      }
      const pathKey = win ? Object.keys(env).find(key => key.toLowerCase() === 'path') : 'PATH';
      const pathValue = pathKey ? env[pathKey] : undefined;
      if (pathKey && pathValue) {
        const entries = pathValue.split(path.delimiter);
        const kept = entries.filter(entry => {
          if (!entry) return true;
          if (droppedDirs.some(dir => isUnder(entry, dir))) return false;
          return !/(^|[\\/])arg0[\\/]codex-arg0[^\\/]*$/.test(entry.replace(/[\\/]+$/, ''));
        });
        if (kept.length !== entries.length) {
          env[pathKey] = kept.join(path.delimiter);
          marks.push(`PATH(${entries.length - kept.length}개 항목)`);
        }
      }
      for (const key of XDG_KEYS) {
        const value = env[key];
        if (value && droppedDirs.some(dir => isUnder(value, dir))) {
          delete env[key];
          marks.push(key);
        }
      }
    }
  }
  return [...sorted, ...marks];
}
