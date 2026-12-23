#!/usr/bin/env node
// Keeps personal data out of the public repository: home-folder paths with a real user name, private network
// addresses, real email addresses, real Tailscale machine names and links to internal notes.
// Runs from the pre-commit hook (staged files) and in CI (all tracked files). Secrets are checked by gitleaks.
//
//   node scripts/check-public-hygiene.mjs            check all tracked files
//   node scripts/check-public-hygiene.mjs --staged   check the staged version of staged files
//   node scripts/check-public-hygiene.mjs --install-hook   point git at .githooks (run by npm prepare)
//
// Maintainers can add their own literal values without publishing them: put one regular expression per line in a
// file outside the repository and set LAIR_PRIVATE_PATTERNS to its path.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const git = (args, options = {}) => execFileSync('git', args, { maxBuffer: 1 << 30, ...options });

if (process.argv.includes('--install-hook')) {
  // npm prepare also runs for installs outside a clone (tarballs, CI caches). Do nothing there.
  try {
    if (process.env.CI || git(['rev-parse', '--is-inside-work-tree'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() !== 'true') process.exit(0);
    let current = '';
    try { current = git(['config', '--get', 'core.hooksPath'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* unset */ }
    // Do not replace a hook setup the contributor already has (husky and similar).
    if (current && current !== '.githooks') console.log(`check-public-hygiene: core.hooksPath is ${current}; run .githooks/pre-commit from your own hook to keep the public checks.`);
    else git(['config', 'core.hooksPath', '.githooks']);
  } catch { /* not a git checkout */ }
  process.exit(0);
}

// Placeholder names that may appear in examples and docs. 'projects' covers build paths remapped to /home/Projects.
// System accounts (Linux Homebrew, Docker images) are not personal either.
const PLACEHOLDER_USERS = new Set(['you', 'me', 'user', 'username', 'name', 'someone', 'example', 'runner', 'shared', 'public', 'default', 'x', 'a', 'ab', 'abc', 'ubuntu', 'admin', 'test', 'alice', 'bob', 'projects', 'linuxbrew', 'node', 'root', 'vscode', 'codespace', 'lairwork']);
// A path right after a host name is part of a web address (https://x.com/home/feed), not a home folder.
const homePath = /(?<!\.[a-z]{2,}(?::\d+)?)(?:\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)/g;
// Private IPv4 ranges. Example addresses from the documentation ranges and a few well-known defaults are allowed.
const privateIp = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g;
const ALLOWED_IPS = new Set(['192.168.0.1', '192.168.1.1', '192.168.0.10', '192.168.1.10', '10.0.0.1', '10.0.0.2', '172.16.0.1']);
const email = /\b[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;
const ALLOWED_EMAIL = /(?:^|\.)(?:example\.(?:com|org|net)|users\.noreply\.github\.com|localhost|invalid|test)$/i;
const ALLOWED_ADDRESSES = new Set(['noreply@anthropic.com', 'git@github.com', 'noreply@github.com']);
// Third-party notices must keep their authors' addresses, and binary files carry vendor metadata.
const keepsAuthorAddresses = name => /(?:^|\/)(?:NOTICE|LICENSE|COPYING|AUTHORS)(?:\.[a-z]+|-[\w.-]+)?$|^licenses\//.test(name);
const RULES = [
  ['home folder of a real user', text => [...text.matchAll(homePath)].some(([, name]) => !PLACEHOLDER_USERS.has(name.toLowerCase()) && !name.startsWith('<'))],
  ['private network address', text => [...text.matchAll(privateIp)].some(([ip]) => !ALLOWED_IPS.has(ip))],
  ['email address', text => [...text.matchAll(email)].some(([address, domain]) => !ALLOWED_ADDRESSES.has(address.toLowerCase()) && !ALLOWED_EMAIL.test(domain) && !/\.(?:png|svg|jpg|js|ts|json)$/i.test(domain))],
  ['Tailscale machine name', text => [...text.matchAll(/\b(?:[a-z0-9-]+\.)?([a-z0-9-]+)\.ts\.net\b/gi)].some(([, tailnet]) => tailnet.toLowerCase() !== 'tailnet')],
  ['link to internal notes', text => /\blair-internal\/(?:notes|archive|mockups)\b/.test(text)],
];
if (process.env.LAIR_PRIVATE_PATTERNS && existsSync(process.env.LAIR_PRIVATE_PATTERNS)) {
  for (const line of readFileSync(process.env.LAIR_PRIVATE_PATTERNS, 'utf8').split('\n')) {
    if (line.trim() && !line.startsWith('#')) { const pattern = new RegExp(line.trim(), 'i'); RULES.push(['private value', text => pattern.test(text)]); }
  }
}
// This file names the patterns it looks for, and lock files hold registry metadata.
const SKIP = new Set(['scripts/check-public-hygiene.mjs', 'package-lock.json']);

const staged = process.argv.includes('--staged');
const files = (staged ? git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']) : git(['ls-files', '-z']))
  .toString().split('\0').filter(name => name && !SKIP.has(name) && !name.endsWith('Cargo.lock'));
const hits = [];
for (const name of files) {
  const bytes = staged ? git(['show', `:${name}`]) : existsSync(name) ? readFileSync(name) : Buffer.alloc(0);
  const views = [name, bytes.toString('utf8')];
  if (bytes.includes(0)) views.push(bytes.toString('latin1'), bytes.toString('utf16le'));
  // The matched value may itself be personal, so only the rule and the file are printed.
  const binary = bytes.includes(0);
  for (const [label, test] of RULES) {
    if (label === 'email address' && (binary || keepsAuthorAddresses(name))) continue;
    if (views.some(test)) hits.push(`${label}: ${name}`);
  }
}
if (hits.length) {
  console.error(`check-public-hygiene: ${hits.length} problem(s). Replace the value with a placeholder (for example /Users/you/ or user@example.com).\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`check-public-hygiene: ${files.length} file(s), 0 problems.`);
