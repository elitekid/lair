<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/lair-logo-transparent-dark.svg">
  <img src="assets/logo/lair-logo-transparent-light.svg" alt="Lair" width="272" height="120">
</picture>

# Lair

[English](README.md) · 한국어

[홈페이지](https://lair.one) · 사용 설명서: [한국어](https://lair.one/docs/), [영어](https://lair.one/docs/en/)

Lair는 Codex, Claude Code, Grok, Antigravity처럼 컴퓨터에 설치해 둔 AI 코딩 에이전트와 함께 일하는 데스크톱 앱입니다. 여러 대화를 나란히 두고, 에이전트가 할 수 있는 일을 승인하고, 다른 컴퓨터·브라우저·폰에서 같은 작업을 이어 합니다.

![Codex 대화와 Claude 대화를 나란히 연 Lair(영어 화면)](assets/screenshots/split-view.png)

## 하는 일

- 여러 엔진을 한 창에서 내 계정과 로그인으로 실행합니다
- 대화를 프로젝트별로 정리하고, 화면 분할(최대 16칸)과 git 작업트리를 씁니다
- 명령·파일 변경 승인, 변경 내용 비교, 파일, 터미널, 내장 브라우저를 보여 줍니다
- 다른 컴퓨터, 웹, 폰에서 내 컴퓨터의 앱에 연결합니다

앱 화면은 영어와 한국어를 지원합니다.

## Pruv로 만듭니다

대화 저장, 문서 읽기, 프로세스 관리 등 Lair의 핵심 부분([`native/`](native)의 약 84,000줄)은 Lair와 함께 만들고 있는 언어 **[Pruv](https://github.com/pruv-lang/pruv)**로 작성합니다. 코드는 AI가 씁니다. 컴파일러가 배열 접근이 범위를 벗어나지 않는지, 정수 계산이 넘치지 않는지, 약속(계약)을 적어 둔 함수(아직 일부)가 그 약속을 지키는지 증명합니다. 라이브러리·운영체제를 부르려고 trusted 로 선언한 Rust 함수는 증명 대상이 아닙니다.

Pruv GitHub: https://github.com/pruv-lang/pruv · [언어 명세](https://github.com/pruv-lang/pruv/blob/main/SPEC.md)

## AI 엔진과 계정 및 기기 연결

1. **공식 CLI** — Lair는 각 AI 엔진의 공식 명령줄 도구(CLI)를 이 컴퓨터에서 그대로 실행합니다. CLI를 수정하거나 재배포하지 않습니다.
2. **구독 로그인** — Claude·ChatGPT 등 구독 로그인은 각 CLI가 진행하고 로그인 정보는 해당 CLI가 이 컴퓨터에 보관합니다. Lair는 로그인 상태를 확인하고, 붙여 넣은 일회용 코드는 해당 CLI에 전달한 뒤 따로 보관하지 않습니다. 구독 로그인 정보를 수집하거나 Lair 운영자에게 보내지 않습니다.
3. **API 키** — Lair는 제공업체 설정에 입력한 API 키를 엔진이 실행되는 컴퓨터에 암호화해 보관합니다. 키는 해당 CLI에 전달하며, 기본 제공업체 또는 직접 지정한 제공업체 주소로 요청할 때만 사용합니다.
4. **기기 연결** — 전체 권한으로 연결한 기기에서는 이 컴퓨터의 엔진 계정으로 작업할 수 있습니다. 제공업체 약관상 계정 공유가 금지될 수 있으므로 본인 기기만 연결하세요. 다른 기기에서 쓰는 방법은 [연결 안내](docs/guide/connect.md)를 보세요.
5. **약관과 사용 정책** — Lair는 계정·구독·사용량을 중개하거나 되팔지 않습니다. 각 엔진에는 해당 제공업체의 약관과 사용 정책이 적용되며, 이를 지킬 책임은 사용자에게 있습니다.

데이터를 어떻게 다루는지는 [개인정보 처리방침](https://lair.one/privacy.html?lang=ko)에서 확인하세요.

## 터미널에서 설치

Lair를 처음 설치할 때 플랫폼에 맞는 명령을 씁니다. Lair가 실행 중이거나 이미 설치돼 있으면 스크립트가 멈춥니다. 지원하지 않는 운영체제나 CPU에서는 오류를 내고 멈춥니다.

**macOS (Apple Silicon·Intel) 또는 Linux (x64·arm64)**

```sh
curl -fsSL https://updates.lair.one/install.sh | sh
```

**Windows (x64·ARM64, PowerShell 5.1 이상)**

```powershell
irm https://updates.lair.one/install.ps1 | iex
```

Windows 11 ARM64 에서는 `install.ps1` 이 ARM64 판을 알아서 받습니다. 직접 받기: https://updates.lair.one/latest/Lair-win32-arm64-setup.exe

스크립트는 [lair.json](https://updates.lair.one/lair.json)에서 최신 판을 고르고, 받은 파일을 확인한 뒤 설치합니다.

- macOS와 Windows에서는 SHA-256 해시를 확인하고, 운영체제 기능으로 코드 서명이 고정된 Lair 서명자의 것인지 확인합니다. macOS에서는 `/Applications/Lair.app`에 설치하고, `/Applications`에 쓸 권한이 없으면 `~/Applications/Lair.app`에 설치합니다.
- Linux에는 glibc, Python 3, OpenSSL 3이 필요합니다. 스크립트는 업데이트 목록의 Ed25519 서명을 확인하고, 받은 파일의 SHA-256 해시를 서명된 목록과 대조합니다. `apt-get`이 있고 권한이 되면 `.deb` 패키지를 설치하고, 아래 rpm 계열을 빼고, 아니면 `.tar.gz`를 `~/.local/opt/lair`에 풉니다. 시스템이 사용자 네임스페이스를 제한하면 압축 파일의 `README-LINUX.txt`대로 `chrome-sandbox` 권한을 설정해 달라고 관리자에게 요청하세요.
- Fedora·RHEL·openSUSE 계열: 권한이 되면 스크립트가 `dnf`나 `zypper`로 `.rpm` 패키지를 설치합니다. 이후 판은 Lair가 `.rpm`을 받아 설치 명령을 알려 줍니다. 패키지에 GPG 서명은 없고, 스크립트가 서명된 업데이트 목록과 대조합니다.
- AppImage(x64·arm64): https://updates.lair.one/latest/Lair-linux-x64.AppImage (또는 `-arm64`)를 받아 `chmod +x` 뒤 실행합니다. 앱 안에서 업데이트합니다. 권한 없는 사용자 네임스페이스와 FUSE(`fusermount3`)가 필요하며, Ubuntu 23.10 이후에는 `.deb`를 쓰세요. `lair` 명령은 설치되지 않습니다.

이후 판은 Lair 안의 업데이트 기능을 씁니다. `.deb`로 설치했으면 Lair가 새 패키지를 다운로드 폴더에 받고 실행할 `sudo apt install` 명령을 알려 줍니다. `.tar.gz`로 설치했으면 앱 안에서 바로 업데이트합니다. 다만 `chrome-sandbox`에 root setuid 권한을 설정했는데 새 판의 `chrome-sandbox`가 다르면, Lair는 압축 파일만 받아 주니 풀어서 다시 설치하세요.

> **Linux에서 0.42.0~0.43.0을 `.tar.gz`로 설치한 경우:** 이 판의 앱 안 업데이트는 적용되지 않습니다. 업데이트를 적용하면 업데이트 없이 앱만 꺼지고, 다시 켜면 이전 판으로 뜨며 대화와 설정은 그대로입니다. 새 판으로 옮기려면 Lair를 끄고 `~/.local/opt/lair` 폴더를 다른 곳으로 옮기거나 지운 뒤 위 설치 명령을 다시 실행하세요. 데이터는 설치 폴더 밖 `~/.config/Lair`에 있어 그대로 남습니다. 이때 `.deb`로 설치되면 위치가 `/opt/lair`로 바뀌고 이후에는 새 패키지를 받아 `sudo apt install`로 설치합니다. `.tar.gz`로 설치되면 위의 `chrome-sandbox` 경우를 빼고 앱 안 업데이트가 다시 정상으로 됩니다.

## 소스에서 빌드

소스에서 빌드하려면 Node.js 26.15.0(`.nvmrc`에 고정), npm, 로그인해 둔 지원 에이전트 CLI 하나 이상이 필요합니다. 데스크톱 앱은 Electron에 포함된 Node.js 24에서 실행됩니다. 네이티브 모듈에는 플랫폼의 빌드 도구와 Rust([rustup](https://rustup.rs))가 필요합니다.

네이티브 모듈은 [Pruv](https://github.com/pruv-lang/pruv)로 작성합니다. 이 저장소 옆에 복제해 두면 빌드가 `native/build.mjs`의 `PRUV_PIN`에 고정된 커밋을 꺼내 씁니다(또는 `PRUV_ROOT`를 그 커밋의 Pruv 체크아웃으로 지정). macOS에서는 Vision 도우미에 LLVM 22(`brew install llvm@22`)도 필요합니다.

```sh
git clone https://github.com/pruv-lang/pruv.git ../pruv
npm ci
npm run build
npx electron . --data-dir="$(pwd)/.local/dev-data"
```

개발할 때는 항상 `--data-dir`를 넘겨, 개발 실행이 설치된 Lair의 데이터를 건드리지 않게 합니다.

타입 검사와 시험(빌드를 먼저 합니다):

```sh
npm run check
npm run check:structure
npm run test:char
npm run test:app-flow
```

`test:char`는 가짜 엔진으로 백엔드 시나리오를 돌립니다. `test:app-flow`는 임시 데이터로 앱을 띄워 시작·저장·재시작을 확인합니다. Claude Code가 설치·로그인돼 있으면 실제 모델 요청(Haiku)도 한 번 보내고, 아니면 그 단계를 건너뛰고 종료 코드 3으로 끝납니다. 화면이 없는 Linux에서는 `xvfb-run -a npm run test:app-flow`로 돌립니다.

플랫폼: macOS, Windows, Linux. 직접 빌드한 결과물은 서명되지 않으며 공식 Lair 빌드가 아닙니다.

음성 입력은 네이티브 음성 인식 모듈(whisper.cpp)을 씁니다. 미리 빌드한 macOS arm64·macOS x64·Windows x64 바이너리는 `vendor/whisper`에 있고, 다시 빌드하려면 `scripts/build-whisper-mac.sh`나 `scripts/build-whisper-windows.ps1`을 보세요.

## 기여와 보안

- [CONTRIBUTING.md](CONTRIBUTING.md): 변경을 보내는 방법(Developer Certificate of Origin 사용)
- [SECURITY.md](SECURITY.md): 취약점을 비공개로 알리는 방법
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

이슈와 풀 리퀘스트는 영어와 한국어 모두 환영합니다.

## 라이선스

Lair는 [Apache License 2.0](LICENSE)을 따릅니다. 서드파티 고지는 [NOTICE](NOTICE)를 보세요.

"Lair" 이름과 로고는 이 라이선스에 포함되지 않습니다. [TRADEMARKS.md](TRADEMARKS.md)를 보세요.

Lair는 독립 프로젝트이며 Anthropic, OpenAI, Google, xAI나 다른 제공업체와 제휴하거나 보증받지 않았습니다. 제품 이름과 상표는 각 소유자의 것이고 호환 도구를 가리키는 데만 씁니다. [licenses/engine-trademark-NOTICE.txt](licenses/engine-trademark-NOTICE.txt)를 보세요.
