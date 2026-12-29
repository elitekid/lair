# Computer use contract test

Fixed programs drive a computer use helper against a test window (Electron). There is no model. Each step is judged by what the window recorded, not by what the helper says.

## macOS

From the repository root, after `npm install`:

```sh
node -e "import('./native/computer-use/build.mjs').then(m => m.buildComputerUse('dist/computer-use'))"
node test/computer-use/contract.mjs --helper dist/computer-use/helper --out /tmp/computer-use-contract.json
```

- The terminal that runs it needs **Accessibility** and **Screen Recording** in System Settings > Privacy & Security.
- Keep the terminal (or another app) in front. The helper works behind it (`CUH_BACK=1`).
- The clipboard holds a test text during the run and is put back at the end. Formats that Electron cannot read and write are lost, so do not run it while something important is on the clipboard.
- Do not type or click in the test window. A drag (`drag-reorder`) can make the helper bring it to the front and use the real pointer, so leave the mouse alone too.

Options: `--only near,dialog` runs some steps, `--keep` keeps the temporary folder, `--electron <path>` uses another Electron, `--args ...` (last) passes arguments to the helper.

## Windows and Linux

Same command with `--helper <runner>` (or `--helper node --args <script>`). The runner must:

- speak the same JSON lines: `start`, `feed`, `end`, `state`, `abort`, and the events `ready`, `result`, `state`, `waiting`, `fatal`;
- find a running app by executable name in `open(name)` and report that name as `app` in `state`;
- write `ERROR ...` or `not finished ...` in `log` when a program could not do its work.

## What is checked

The test window runs from a copy of Electron named `LairContract<pid>`, so the helper cannot mistake another app for it. No input is sent until the helper reports that name. Only processes started by the test are ended.

For every step: the record changed exactly as `steps.mjs` says and in nothing else, `done` is not false (and is accepted when the window shows the proof), no key or mouse button stays down, the clipboard is unchanged, and the time of the program. `covered-*` steps have a window of another program (the plain Electron) on top, which must receive no input.

A key released while Command is held is not followed, because macOS sends no keyup for it.
