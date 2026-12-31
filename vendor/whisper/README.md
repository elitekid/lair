# whisper.cpp Node 부품

음성 받아쓰기가 쓰는 기기 안 Whisper 부품이다.

- 원본: https://github.com/mybigday/whisper.node 태그 1.1.3(npm @fugood/whisper.node 1.1.3), whisper.cpp는 그 태그의 하위 모듈. 둘 다 MIT(LICENSE-whisper.node, LICENSE-whisper.cpp).
- 고친 것: whisper-node-audio-ctx.patch 한 곳. 원본은 계산 창 길이(audioCtx)를 Parakeet에만 넘기고 Whisper에는 넘기지 않는다. 이 패치로 Whisper에도 넘겨 14초 이하 조각을 15초 창(audioCtx 750)으로 계산한다. 넘기지 않거나 0이면 원본과 같다.
- darwin-arm64/index.node: 위 패치를 넣어 scripts/build-whisper-mac.sh로 빌드한 Mac Apple Silicon용 부품(Metal, macOS 13.3 이상). 원본 빌드 스크립트의 기본 배포 목표 15.0을 13.3으로 낮췄다. CPU 행렬 계산(Accelerate cblas_sgemm)이 13.3부터라 그 아래로는 내리지 않는다. 소스 경로는 whisper.node 로 바꿔 빌드 컴퓨터의 임시 폴더 경로가 들어가지 않는다.
  - SHA-256 ad4acbeae13d4702b168cf8733ae11e829fd9f3140bc28f79e42a046cf83aee4
  - npm 원본 부품은 audioCtx를 무시한다.
- darwin-x64/index.node: 같은 패치를 넣어 `sh scripts/build-whisper-mac.sh x64` 로 빌드한 Intel Mac용 부품(macOS 13.3 이상). Metal 없이 CPU(Accelerate)로 돌고 AVX2·FMA·F16C·BMI2를 켰다(macOS 13을 돌리는 Intel Mac은 모두 지원).
  - SHA-256 ecc12f9599ac25301caa499b4569c78ad915b63b9ba230d0f7c6b3b4866fe32c
- win32-x64/index.node: 위 패치를 넣어 scripts/build-whisper-windows.ps1로 PC에서 빌드한 Windows x64 CPU판. Visual Studio 2022(MSVC 19.44, Windows SDK 10.0.26100)로 AVX2·FMA·F16C·BMI2를 켜고 OpenMP를 껐다. npm 원본 Windows 부품은 교차 빌드용 도구 모음 파일로 빌드돼 이 명령 확장이 모두 꺼져 있다. AVX2가 없는 CPU에서는 돌지 않는다.
  - SHA-256 a90417cc0fb21c6cdf56f2d490c3ceb6aedd4559c1cb948a3b8c2990f0466ec8
- linux-x64/index.node: 위 패치를 넣어 scripts/build-whisper-linux.sh 로 Rocky Linux 9 컨테이너에서 빌드한 Linux x64 CPU판(GCC 11.5). AVX2·FMA·F16C·BMI2 를 켜고 OpenMP 를 껐다. GLIBC 2.34·GLIBCXX 3.4.29 를 요구한다. npm 원본 Linux x64 부품은 프로세서 이름이 ggml 에 맞지 않아 SIMD 없이 빌드돼 있다. AVX2 가 없는 CPU 에서는 돌지 않아 앱이 그 컴퓨터에서는 싣지 않는다.
  - SHA-256 370ed6a7abf2077ea6bbaa4018c98a92bdddfc1af86abe432caf4989ec6e96bd
- ggml-silero-v6.2.0.bin: 말소리 판별(Silero VAD) 모델. https://huggingface.co/ggml-org/whisper-vad 에서 받았다. MIT(LICENSE-silero-vad, https://github.com/snakers4/silero-vad).
  - SHA-256 2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987
- Windows·Linux x64 Vulkan판은 npm 원본(@fugood/node-whisper-<플랫폼>-vulkan 1.1.3, 계산 창 30초)을 포장 스크립트가 받아 싣는다.
- Windows ARM64 포장은 자체 빌드 없이 npm 원본(@fugood/node-whisper-win32-arm64-vulkan, @fugood/node-whisper-win32-arm64 1.1.3, 계산 창 30초)을 받아 Vulkan, CPU 순으로 싣는다.
- Linux 의 npm 원본 부품(x64 Vulkan판, arm64 Vulkan·CPU판)은 libstdc++ 3.4.30 을 요구해 RHEL·Rocky 9(3.4.29)에서 뜨지 않는다. 걸리는 함수는 std::condition_variable::wait 하나이고 libstdc++ 가 옛 판(3.4.11)도 내보내므로, 포장 스크립트가 요구 판 이름을 3.4.11 로 바꿔 싣는다(package-windows-preview.py relabel_libstdcxx).
- 개발 빌드(scripts/build.mjs)는 npm 원본 부품(@fugood/node-whisper-<플랫폼>)이 node_modules에 있으면 싣는다(계산 창 30초). package.json 의존성에는 넣지 않는다.
