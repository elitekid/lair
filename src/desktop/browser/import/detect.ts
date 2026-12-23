// Detect installed browsers and profiles by name without reading password or cookie values.
import { readFile, realpath, stat } from 'node:fs/promises';
import { chromiumCandidates, firefoxRoots, pathFor, type ChromiumCandidate } from './catalog';
import type { DetectBrowsers, DetectedBrowser, DetectedProfile } from './protocol';

type PathModule = ReturnType<typeof pathFor>;

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

async function isDir(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

async function readText(path: string): Promise<string | null> {
  try { return (await readFile(path, 'utf8')).replace(/^﻿/, ''); } catch { return null; }
}

async function readJson(path: string): Promise<unknown> {
  const text = await readText(path);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

/** Deduplication key for roots pointing to the same directory. */
async function rootKey(path: string, platform: NodeJS.Platform): Promise<string> {
  let real = path;
  try { real = await realpath(path); } catch { /* Keep the original if absent. */ }
  return platform === 'win32' ? real.toLowerCase() : real;
}

/** Return null for a profile folder lacking both password and cookie files. */
async function inspectChromiumProfile(p: PathModule, dir: string, id: string, name: string): Promise<DetectedProfile | null> {
  const [login, account, network, plain] = await Promise.all([
    isFile(p.join(dir, 'Login Data')), isFile(p.join(dir, 'Login Data For Account')),
    isFile(p.join(dir, 'Network', 'Cookies')), isFile(p.join(dir, 'Cookies')),
  ]);
  const logins = login || account;
  const cookies = network || plain;
  if (!logins && !cookies) return null;
  return { id, name, logins, cookies, path: dir };
}

function safeFolder(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

async function detectChromium(c: ChromiumCandidate, p: PathModule): Promise<DetectedBrowser | null> {
  if (!(await isDir(c.root))) return null;
  const profiles: DetectedProfile[] = [];
  // The root itself may be a profile, as in Opera.
  const rootIsProfile = await isFile(p.join(c.root, 'Login Data'));
  if (rootIsProfile) {
    const own = await inspectChromiumProfile(p, c.root, 'Default', 'Default');
    if (own) profiles.push(own);
  }
  const cache = record(record(record(await readJson(p.join(c.root, 'Local State')))?.profile)?.info_cache);
  const folders: { id: string; name: string }[] = [];
  for (const [id, info] of Object.entries(cache ?? {})) {
    if (!safeFolder(id)) continue;
    const name = record(info)?.name;
    folders.push({ id, name: typeof name === 'string' && name.length > 0 ? name : id });
  }
  if (folders.length === 0) folders.push({ id: 'Default', name: 'Default' });
  const found = await Promise.all(folders
    .filter((f) => !(rootIsProfile && f.id === 'Default'))
    .map((f) => inspectChromiumProfile(p, p.join(c.root, f.id), f.id, f.name)));
  for (const profile of found) if (profile) profiles.push(profile);
  if (profiles.length === 0) return null;
  const browser: DetectedBrowser = { id: c.id, family: 'chromium', label: c.label, root: c.root, profiles };
  if (c.keychainService) browser.keychainService = c.keychainService;
  if (c.keychainAccount) browser.keychainAccount = c.keychainAccount;
  if (c.secretApplications) browser.secretApplications = c.secretApplications;
  if (c.kwallet) browser.kwallet = c.kwallet;
  return browser;
}

interface IniSection { name: string; values: Map<string, string> }

function parseIni(text: string): IniSection[] {
  const sections: IniSection[] = [];
  let current: IniSection | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      current = { name: line.slice(1, -1), values: new Map() };
      sections.push(current);
      continue;
    }
    const eq = line.indexOf('=');
    if (!current || eq <= 0) continue;
    current.values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return sections;
}

async function detectFirefoxProfiles(root: string, p: PathModule): Promise<DetectedProfile[]> {
  const text = await readText(p.join(root, 'profiles.ini'));
  if (text === null) return [];
  const sections = parseIni(text);
  const entries: { id: string; name: string; dir: string }[] = [];
  for (const s of sections) {
    if (!/^Profile\d+$/.test(s.name)) continue;
    const path = s.values.get('Path');
    if (!path) continue;
    const relative = s.values.get('IsRelative') !== '0';
    entries.push({ id: path, name: s.values.get('Name') || path, dir: relative ? p.join(root, path) : path });
  }
  // Show each installation's default profile first.
  const defaults = sections.filter((s) => s.name.startsWith('Install')).map((s) => s.values.get('Default')).filter((v): v is string => !!v);
  const rank = (id: string): number => {
    const i = defaults.indexOf(id);
    return i < 0 ? defaults.length : i;
  };
  const ordered = entries.map((e, index) => ({ e, index })).sort((a, b) => rank(a.e.id) - rank(b.e.id) || a.index - b.index).map((x) => x.e);
  const found = await Promise.all(ordered.map(async (e): Promise<DetectedProfile | null> => {
    const [logins, cookies] = await Promise.all([isFile(p.join(e.dir, 'logins.json')), isFile(p.join(e.dir, 'cookies.sqlite'))]);
    return logins || cookies ? { id: e.id, name: e.name, logins, cookies, path: e.dir } : null;
  }));
  return found.filter((x): x is DetectedProfile => x !== null);
}

export const detectBrowsers: DetectBrowsers = async (platform, home, env) => {
  const p = pathFor(platform);
  const seen = new Set<string>();
  const result: DetectedBrowser[] = [];

  const chromium = await Promise.all(chromiumCandidates(platform, home, env).map(async (c) => ({
    key: await rootKey(c.root, platform), browser: await detectChromium(c, p),
  })));
  for (const { key, browser } of chromium) {
    if (!browser || seen.has(key)) continue;
    seen.add(key);
    result.push(browser);
  }

  const firefox = await Promise.all(firefoxRoots(platform, home, env).map(async (root) => ({
    root, key: await rootKey(root, platform), profiles: await detectFirefoxProfiles(root, p),
  })));
  const roots = firefox.filter((f) => {
    if (f.profiles.length === 0 || seen.has(`firefox:${f.key}`)) return false;
    seen.add(`firefox:${f.key}`);
    return true;
  });
  roots.forEach((f, i) => {
    result.push({ id: i === 0 ? 'firefox' : `firefox-${i + 1}`, family: 'firefox', label: 'Firefox', root: f.root, profiles: f.profiles });
  });
  return result;
};
