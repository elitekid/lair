<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/lair-logo-transparent-dark.svg">
  <img src="assets/logo/lair-logo-transparent-light.svg" alt="Lair" width="272" height="120">
</picture>

# Lair

Lair is a desktop app for working with AI coding agents that are already installed on your computer, such as Codex, Claude Code, Grok and Antigravity. You keep many conversations side by side, approve what the agents are allowed to do, and pick up the same work from another computer, a browser or a phone.

## What it does

- Runs several engines in one window, with your own accounts and logins
- Organizes conversations by project, with split panes (up to 16) and git worktrees
- Shows command and file-change approvals, diffs, files, a terminal and a built-in browser
- Connects to the app on your computer from another computer, the web or a phone

The app UI is available in English and Korean.

## AI engines, accounts and connected devices

1. **Official CLIs.** Lair runs each AI engine’s official command-line tool (CLI) on this computer as provided. Lair does not modify or redistribute these tools.
2. **Subscription sign-in.** For Claude, ChatGPT and other subscriptions, each CLI handles sign-in and stores your credentials on this computer. Lair checks your sign-in status and passes any one-time code you paste to the CLI without keeping a copy. Lair does not collect your subscription credentials or send them to its operators.
3. **API keys.** Lair encrypts API keys you enter in provider settings and stores them on the computer running the engine. It passes each key to the CLI and uses it only for requests to the default provider or the provider address you specify.
4. **Connected devices.** Devices with full access can use this computer's engine accounts. Your provider's terms may prohibit account sharing, so connect only your own devices.
5. **Terms and usage.** Lair does not broker or resell accounts, subscriptions or usage. Each provider’s terms and usage policies apply to its engines. You are responsible for following them.

## AI 엔진과 계정 및 기기 연결

1. **공식 CLI** — Lair는 각 AI 엔진의 공식 명령줄 도구(CLI)를 이 컴퓨터에서 그대로 실행합니다. CLI를 수정하거나 재배포하지 않습니다.
2. **구독 로그인** — Claude·ChatGPT 등 구독 로그인은 각 CLI가 진행하고 로그인 정보는 해당 CLI가 이 컴퓨터에 보관합니다. Lair는 로그인 상태를 확인하고, 붙여 넣은 일회용 코드는 해당 CLI에 전달한 뒤 따로 보관하지 않습니다. 구독 로그인 정보를 수집하거나 Lair 운영자에게 보내지 않습니다.
3. **API 키** — Lair는 공급자 설정에 입력한 API 키를 엔진이 실행되는 컴퓨터에 암호화해 보관합니다. 키는 해당 CLI에 전달하며, 기본 공급자 또는 직접 지정한 공급자 주소로 요청할 때만 사용합니다.
4. **기기 연결** — 전체 권한으로 연결한 기기에서는 이 컴퓨터의 엔진 계정으로 작업할 수 있습니다. 제공사 약관상 계정 공유가 금지될 수 있으므로 본인 기기만 연결하세요.
5. **약관과 사용 정책** — Lair는 계정·구독·사용량을 중개하거나 되팔지 않습니다. 각 엔진에는 해당 제공사의 약관과 사용 정책이 적용되며, 이를 지킬 책임은 사용자에게 있습니다.

## Install from a terminal

Use the command for your platform to install Lair for the first time. The scripts stop if Lair is running or already installed. They also stop with an error on unsupported operating systems or CPUs.

**macOS (Apple Silicon) or Linux (x64 or arm64)**

```sh
curl -fsSL https://updates.lair.one/install.sh | sh
```

**Windows (x64, PowerShell 5.1 or later)**

```powershell
irm https://updates.lair.one/install.ps1 | iex
```

The scripts select the latest release from [lair.json](https://updates.lair.one/lair.json) and verify the download before installing it.

- On macOS and Windows, the script checks the SHA-256 hash and uses the operating system to verify the code signature against the pinned Lair signer. On macOS, it installs Lair at `/Applications/Lair.app` or, if you lack write access to `/Applications`, at `~/Applications/Lair.app`.
- Linux requires glibc, Python 3 and OpenSSL 3. The script verifies the update feed’s Ed25519 signature and checks the download’s SHA-256 hash against the signed feed. It installs the `.deb` package if `apt-get` is available and you have the required permissions. Otherwise, it unpacks the `.tar.gz` archive into `~/.local/opt/lair`. If your system restricts user namespaces, ask an administrator to set the `chrome-sandbox` permissions as described in the archive’s `README-LINUX.txt`.

Use Lair’s built-in updater for future releases. For `.deb` installations, Lair provides a link to the new package.

> **Linux `.tar.gz` installs of 0.42.0–0.43.0:** the built-in updater in these versions cannot apply updates. Applying an update closes Lair without updating, and reopening it starts the old version with your chats and settings unchanged. To move to a newer version, quit Lair, move `~/.local/opt/lair` aside (or delete it), then run the install command above again. Your data stays in `~/.config/Lair`, outside the install folder. If the command installs the `.deb` package this time, Lair moves to `/opt/lair` and later updates come as a link to the new package; `.tar.gz` installs update inside the app again.
>
> **Linux에서 0.42.0~0.43.0을 `.tar.gz`로 설치한 경우:** 이 판의 앱 안 업데이트는 적용되지 않습니다. 업데이트를 적용하면 업데이트 없이 앱만 꺼지고, 다시 켜면 이전 판으로 뜨며 대화와 설정은 그대로입니다. 새 판으로 옮기려면 Lair를 끄고 `~/.local/opt/lair` 폴더를 다른 곳으로 옮기거나 지운 뒤 위 설치 명령을 다시 실행하세요. 데이터는 설치 폴더 밖 `~/.config/Lair`에 있어 그대로 남습니다. 이때 `.deb`로 설치되면 위치가 `/opt/lair`로 바뀌고 이후 업데이트는 새 패키지 링크로 안내합니다. `.tar.gz`로 설치되면 이후 앱 안 업데이트가 다시 정상으로 됩니다.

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

Type check:

```sh
npm run check
```

Platforms: macOS, Windows and Linux. Builds you make yourself are unsigned and are not official Lair builds.

Voice input uses a native speech recognition module (whisper.cpp). Prebuilt macOS arm64 and Windows x64 binaries are in `vendor/whisper`; to rebuild them, see `scripts/build-whisper-mac.sh` or `scripts/build-whisper-windows.ps1`.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md): how to send changes (we use the Developer Certificate of Origin)
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

Issues and pull requests in English or Korean are both welcome.

## License

Lair is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for third-party notices.

The name "Lair" and the Lair logos are not covered by that license. See [TRADEMARKS.md](TRADEMARKS.md).

Lair is an independent project and is not affiliated with or endorsed by Anthropic, OpenAI, Google, xAI, or any other provider. Product names and trademarks belong to their respective owners and are used only to identify compatible tools. See [licenses/engine-trademark-NOTICE.txt](licenses/engine-trademark-NOTICE.txt).
