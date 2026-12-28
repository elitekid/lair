# Contributing to Lair

Thank you for helping. English or Korean is fine everywhere.

## What we take

- Bug reports with steps to reproduce are the most useful thing you can send. Open an issue with the bug report form.
- Small fixes for a reported bug are welcome as pull requests.
- Features and larger changes start in [Discussions](https://github.com/elitekid/lair/discussions), not as a pull request. A feature pull request without an agreed discussion may be closed, even if the code is good. Lair's scope is kept small on purpose.
- Questions and quick help: [Discord](https://discord.gg/puGfRaHfBb).
- Security problems: report them privately. See [SECURITY.md](SECURITY.md).

Follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting a bug

Include the Lair version (Settings > About), your OS, the AI engine and its CLI version, what you did, what you expected and what happened. Remove personal data (paths with your name, account names, tokens) from logs and screenshots.

## Developer Certificate of Origin (DCO)

Every commit must be signed off. The sign-off states that you wrote the change, or otherwise have the right to submit it under the project license, as described in the [Developer Certificate of Origin 1.1](https://developercertificate.org/).

```sh
git commit -s -m "Fix the pane focus after closing a tab"
```

This adds `Signed-off-by: Your Name <you@example.com>` to the commit message. A GitHub noreply address is fine. To add a missing sign-off to your branch, run `git rebase --signoff main` and push again.

There is no contributor license agreement. Contributions are accepted under the [Apache License 2.0](LICENSE).

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep one pull request to one change. No unrelated refactoring.
3. Build, check and test (see "Build from source" in the [README](README.md)):
   ```sh
   npm ci
   npm run check
   npm run check:structure
   npm run build
   npm run test:char
   npm run test:app-flow
   ```
   `test:app-flow` opens the app and, with a signed-in Claude Code, sends one real model request. Without one it skips that step and exits with code 3. CI runs the same commands on Linux for every pull request.
4. Try the change in the app with a separate data folder (`--data-dir`) and say in the pull request what you checked and what you did not.
5. New UI text needs both the English and the Korean string.
6. For a visible UI change, attach a screenshot without personal data.
7. `npm ci` installs a pre-commit hook that checks staged files for personal paths, private addresses and secrets (gitleaks, if installed). CI runs the same checks.

The rules for code layout are in [AGENTS.md](AGENTS.md); they apply to people and coding agents alike.

## Layout

- `src/backend`: sessions, storage and engine connections
- `src/desktop`: Electron windows, startup and shutdown
- `src/renderer`: the app UI (also used by the web client in `src/web`)
- `src/remote`: connections from other computers and phones
- `src/shared`: types, schemas and policy data shared between the layers
- `native`: native modules written in Pruv and Rust
