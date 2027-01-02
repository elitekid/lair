# Lair

Rules for coding agents (and people) working in this repository. Write new code comments and commit messages in English. Many existing documents are in Korean.

## Scope

- The request is the upper limit. Decide the deliverable and the done condition first, finish only that, and report other problems you found as follow-ups.
- Do not add plans, refactoring, abstractions, new dependencies, guards, test files or documents that the change does not need.
- Check only the failure paths your change touches. Do not claim a real engine connection works from a fake engine.

## Running the app while developing

- Always start the app with `--data-dir` pointing to a separate test folder, so a development run never touches the data of an installed Lair.
- Use test browsers with `--use-mock-keychain --password-store=basic`. Do not read the user keychain or copy engine login files.
- Stop only the processes you started (by PID). Do not use `pkill -f`.
- Type check with `npm run check`. Build with `npm run build`.

## Where code goes

- `src/desktop`: windows, startup, shutdown and messages with trusted screens only.
- Do not add a channel that changes arbitrary session fields, or general event systems and abstraction layers that are not needed.
- `src/backend`: run order and session state. Storage commits and recovery stay in the storage layer.
- Engine connections (`src/backend/*-engine.ts` and `src/backend/engine-*.ts`): running the external CLI and reading its events.
- `src/renderer` and `src/web`: display and input only. They never import Node or Electron.
- `src/shared`: types, schemas and fixed policy data only. No decision functions, conditions, user-facing text or labels.

## Behavior that must hold

- The app data folder, the app work root and a session's work folder are different things. A changed root is saved, new runs are blocked, and it applies through an internal restart. Existing conversations outside the scope are kept. Do not decide scope by path prefix alone, and do not allow external symbolic links.
- Retrying a result save never runs the AI again. It stores the original answer, usage and run id as they were, and never overwrites a different result that is already stored.
- Do not guess completion, usage or whether a run happened. If the original run cannot be confirmed, do not re-run it automatically.
- Support everything the engines can do by default.

## Structure rules

1. A new request goes into a domain request file (input schema and a one-line policy) and a handler module. `src/backend/service.ts`, `src/desktop/main.ts` and `src/shared/contracts.ts` only get the wiring. New features of `src/desktop/preview-browser.ts` and `src/renderer/browser-panel.ts` go into `src/desktop/browser/` and `src/renderer/browser-*.ts`. These five files stay under the limits in `scripts/hotspot-limits.json`; when they shrink, lower the limit. When a file reaches its limit, move that area into a domain module. Do not meet a limit by merging lines or deleting line breaks.
2. Request kinds, channel lists, limit constants and allow lists are defined once across all layers, web and phone included. Copies kept for older versions are generated and covered by the fingerprint check.
3. The UI, the phone and the desktop branch on codes and kinds, not on human-readable text from the backend. New user-facing backend text is sent as an i18n key.
4. Pass domain functions only the functions and values they need, not whole service or settings objects.
5. Change renderer `app` state only through the functions in `src/renderer/state.ts`.
6. Every new subscription, timer or watcher gets its release path in the same change.
7. Layer boundaries are defined in `.dependency-cruiser.cjs`. New violations are not allowed; an exception goes into that file with its reason. Storage migration code does not import feature code; it copies what it needs.
8. New runtime libraries, general event systems, DI or RPC frameworks need a maintainer decision first. Add dependencies one at a time with a reason.

## UI

- Add both the English and the Korean string for any new UI text, and check the English UI for clipped text and missing keys.
- Use the existing theme variables. Do not hard-code colors.
- New rows, tabs, cards and chips register their actions in the shared context menu (`src/renderer/context-menu.ts`).
- A new user action (IPC channel, request or screen command) is registered in `src/shared/app-action-coverage.ts` with whether the AI can use it. Korean descriptions of actions and arguments go into the table in `src/backend/app-action-korean.ts`, not into comments; fields filled by the request gate are hidden with the `@gatewayOnly` tag.
- Copied CSS in `src/renderer/lair/css` is kept as is; adjust it in `src/renderer/app.css`.

## Pruv

Native modules are written in Pruv (https://github.com/pruv-lang/pruv). `native/build.mjs` uses the Pruv commit pinned in `PRUV_PIN`, from `PRUV_ROOT` or a sibling `../pruv` clone. Bridge code between Pruv and Electron or Rust libraries only converts types, ownership and errors; logic belongs in `.pruv` files.

The largest Pruv areas under `native/` are `checkpoints` (conversation storage), `documents` (document reading), `processes` (process management), `assets`, `engine-import`, `codex-events` (reading the Codex event stream) and `engine-events` (reading the output of Claude, Grok, Antigravity and ACP engines; compiled into the `checkpoints` module). Do not guess Pruv syntax; read the language spec: https://github.com/pruv-lang/pruv/blob/main/SPEC.md

## Commits

- Sign off every commit (`git commit -s`, see CONTRIBUTING.md).
- Add files by name. Do not commit `.local`, `dist`, `artifacts` or secrets.
- User-visible changes get a Korean and an English entry under `next` in `release-notes.json` (`node scripts/release-notes.mjs check`).
- The pre-commit hook (`npm ci` installs it) runs `scripts/check-public-hygiene.mjs` and gitleaks. Do not bypass it.
