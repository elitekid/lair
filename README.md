<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/lair-logo-transparent-dark.svg">
  <img src="assets/logo/lair-logo-transparent-light.svg" alt="Lair" width="272" height="120">
</picture>

# Lair

English · [한국어](README.ko.md)

[Homepage](https://lair.one) · User guide: [English](https://lair.one/docs/en/), [Korean](https://lair.one/docs/)

Lair is a desktop app for working with AI coding agents that are already installed on your computer, such as Codex, Claude Code, Grok and Antigravity. You keep many conversations side by side, approve what the agents are allowed to do, and pick up the same work from another computer, a browser or a phone.

![Lair with a Codex chat and a Claude chat open side by side](assets/screenshots/split-view.png)

## What it does

- Runs several engines in one window, with your own accounts and logins
- Organizes conversations by project, with split panes (up to 16) and git worktrees
- Shows command and file-change approvals, diffs, files, a terminal and a built-in browser
- Connects to the app on your computer from another computer, the web or a phone

The app UI is available in English and Korean.

## Built with Pruv

Conversation storage, document reading, process management and other core parts of Lair (about 84,000 lines in [`native/`](native)) are written in **[Pruv](https://github.com/pruv-lang/pruv)**, a language we are building alongside Lair. AI writes the code. The compiler proves that array accesses stay in bounds, that integer arithmetic does not overflow, and that functions with written contracts (still a minority) keep them. The Rust functions that this code declares as trusted, for libraries and the operating system, are not proved.

Pruv on GitHub: https://github.com/pruv-lang/pruv · [Language spec](https://github.com/pruv-lang/pruv/blob/main/SPEC.md)

## AI engines, accounts and connected devices

1. **Official CLIs.** Lair runs each AI engine’s official command-line tool (CLI) on this computer as provided. Lair does not modify or redistribute these tools.
2. **Subscription sign-in.** For Claude, ChatGPT and other subscriptions, each CLI handles sign-in and stores your credentials on this computer. Lair checks your sign-in status and passes any one-time code you paste to the CLI without keeping a copy. Lair does not collect your subscription credentials or send them to its operators.
3. **API keys.** Lair encrypts API keys you enter in provider settings and stores them on the computer running the engine. It passes each key to the CLI and uses it only for requests to the default provider or the provider address you specify.
4. **Connected devices.** Devices with full access can use this computer's engine accounts. Your provider's terms may prohibit account sharing, so connect only your own devices. To set up access from another device, see the [connection guide](docs/guide/connect.md) (in Korean).
5. **Terms and usage.** Lair does not broker or resell accounts, subscriptions or usage. Each provider’s terms and usage policies apply to its engines. You are responsible for following them.

For how Lair handles your data, see the [privacy policy](https://lair.one/privacy.html?lang=en).

## Install from a terminal

Use the command for your platform to install Lair for the first time. The scripts stop if Lair is running or already installed. They also stop with an error on unsupported operating systems or CPUs.

**macOS (Apple Silicon or Intel) or Linux (x64 or arm64)**

```sh
curl -fsSL https://updates.lair.one/install.sh | sh
```

**Windows (x64 or ARM64, PowerShell 5.1 or later)**

```powershell
irm https://updates.lair.one/install.ps1 | iex
```

On Windows 11 ARM64, `install.ps1` picks the ARM64 build automatically. Direct download: https://updates.lair.one/latest/Lair-win32-arm64-setup.exe

The scripts select the latest release from [lair.json](https://updates.lair.one/lair.json) and verify the download before installing it.

- On macOS and Windows, the script checks the SHA-256 hash and uses the operating system to verify the code signature against the pinned Lair signer. On macOS, it installs Lair at `/Applications/Lair.app` or, if you lack write access to `/Applications`, at `~/Applications/Lair.app`.
- Linux requires glibc, Python 3 and OpenSSL 3. The script verifies the update feed’s Ed25519 signature and checks the download’s SHA-256 hash against the signed feed. It installs the `.deb` package if `apt-get` is available and you have the required permissions. Otherwise, except on the RPM systems below, it unpacks the `.tar.gz` archive into `~/.local/opt/lair`. If your system restricts user namespaces, ask an administrator to set the `chrome-sandbox` permissions as described in the archive’s `README-LINUX.txt`.
- Fedora, RHEL and openSUSE family: the script installs the `.rpm` package with `dnf` or `zypper` when you have the required permissions. Lair downloads later `.rpm` releases and shows the command to install them. The packages are not GPG-signed; the script checks them against the signed update feed.
- AppImage (x64 and arm64): download it from https://updates.lair.one/latest/Lair-linux-x64.AppImage (or `-arm64`), run `chmod +x`, then start it. It updates inside the app. It needs unprivileged user namespaces and FUSE (`fusermount3`); on Ubuntu 23.10 and later, use the `.deb` instead. The AppImage does not install the `lair` command.

Use Lair’s built-in updater for future releases. For `.deb` installations, Lair downloads the new package to your Downloads folder and shows the `sudo apt install` command to run. `.tar.gz` installs update inside the app. The exception is when you set root setuid permissions on `chrome-sandbox` and the new version ships a different one: Lair then downloads the archive for you to extract and reinstall.

> **Linux `.tar.gz` installs of 0.42.0–0.43.0:** the built-in updater in these versions cannot apply updates. Applying an update closes Lair without updating, and reopening it starts the old version with your chats and settings unchanged. To move to a newer version, quit Lair, move `~/.local/opt/lair` aside (or delete it), then run the install command above again. Your data stays in `~/.config/Lair`, outside the install folder. If the command installs the `.deb` package this time, Lair moves to `/opt/lair` and later updates are downloaded for you to install with `sudo apt install`; `.tar.gz` installs update inside the app again, except in the `chrome-sandbox` case above.

## Build from source

To build from source, use Node.js 26.15.0 (pinned in `.nvmrc`), npm and at least one supported agent CLI that you have already signed in to. The desktop app runs on Electron's bundled Node.js 24. Native modules need your platform's build tools and Rust ([rustup](https://rustup.rs)).

Native modules are written in [Pruv](https://github.com/pruv-lang/pruv). Clone it next to this repository; the build extracts the commit pinned as `PRUV_PIN` in `native/build.mjs` (or set `PRUV_ROOT` to a Pruv checkout of that commit). On macOS the Vision helper also needs LLVM 22 (`brew install llvm@22`).

```sh
git clone https://github.com/pruv-lang/pruv.git ../pruv
npm ci
npm run build
npx electron . --data-dir="$(pwd)/.local/dev-data"
```

Always pass `--data-dir` while developing so that a development run never touches the data of an installed Lair.

Type check and tests (run the build first):

```sh
npm run check
npm run check:structure
npm run test:char
npm run test:app-flow
```

`test:char` runs the backend scenarios with stand-in engines. `test:app-flow` starts the app with temporary data and checks startup, saving and restart. If Claude Code is installed and signed in, it also sends one real model request (Haiku). Otherwise that step is skipped and the command exits with code 3. On Linux without a display, run it with `xvfb-run -a npm run test:app-flow`.

Platforms: macOS, Windows and Linux. Builds you make yourself are unsigned and are not official Lair builds.

Voice input uses a native speech recognition module (whisper.cpp). Prebuilt macOS arm64, macOS x64 and Windows x64 binaries are in `vendor/whisper`; to rebuild them, see `scripts/build-whisper-mac.sh` or `scripts/build-whisper-windows.ps1`.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md): how to send changes (we use the Developer Certificate of Origin)
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

Issues and pull requests in English or Korean are both welcome.

## License

Lair is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for third-party notices.

The name "Lair" and the Lair logos are not covered by that license. See [TRADEMARKS.md](TRADEMARKS.md).

Lair is an independent project and is not affiliated with or endorsed by Anthropic, OpenAI, Google, xAI, or any other provider. Product names and trademarks belong to their respective owners and are used only to identify compatible tools. See [licenses/engine-trademark-NOTICE.txt](licenses/engine-trademark-NOTICE.txt).
