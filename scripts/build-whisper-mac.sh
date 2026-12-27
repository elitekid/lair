#!/bin/sh
# Rebuild a Mac whisper.cpp Node addon (@fugood/whisper.node 1.1.3) with the compute window patch
# and replace vendor/whisper/darwin-<arch>/index.node.
# Usage: sh scripts/build-whisper-mac.sh [arm64|x64] (default arm64). Either arch builds on any Mac.
# Requires git, Node, npm, Xcode command line tools and cmake (install with `uv tool install cmake`).
# Match upstream scripts/build-macos.sh except for lowering the deployment target from 15.0 to 13.3.
# macOS 13 and 14 cannot load a 15.0 build. CPU matrix multiplication (Accelerate cblas_sgemm) requires 13.3.
# The x64 build runs on the CPU only (ggml's Metal backend targets Apple GPUs) with AVX2, FMA, F16C and BMI2,
# which every Intel Mac that runs macOS 13 has. GGML_NATIVE stays off so the build machine's CPU does not matter.
set -eu
ARCH=${1:-arm64}
case "$ARCH" in
  arm64) CPU=arm64 ;;
  x64) CPU=x86_64 ;;
  *) echo "usage: $0 [arm64|x64]" >&2; exit 2 ;;
esac
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$WORK"' EXIT
# Map source paths to whisper.node so errors (__FILE__) and debug info omit the build machine's temporary directory.
# Cover both /var from mktemp and /private/var after CMake resolves the path.
MAP="-ffile-prefix-map=$WORK/src=whisper.node -ffile-prefix-map=${WORK#/private}/src=whisper.node"
export CFLAGS="$MAP" CXXFLAGS="$MAP" OBJCFLAGS="$MAP" OBJCXXFLAGS="$MAP"
git clone --quiet --depth 1 --branch 1.1.3 --recurse-submodules --shallow-submodules \
  https://github.com/mybigday/whisper.node.git "$WORK/src"
cd "$WORK/src"
git apply "$ROOT/vendor/whisper/whisper-node-audio-ctx.patch"
npm install --ignore-scripts --no-audit --no-fund
export MACOSX_DEPLOYMENT_TARGET=13.3 CMAKE_OSX_DEPLOYMENT_TARGET=13.3
# cmake-js sets CMAKE_CXX_FLAGS directly, ignoring CXXFLAGS. Append to the C++ Release flags (CMake defaults to -O3 -DNDEBUG).
set -- "--CDCMAKE_CXX_FLAGS_RELEASE=-O3 -DNDEBUG $MAP"
if [ "$ARCH" = x64 ]; then
  set -- "$@" --CDCMAKE_OSX_ARCHITECTURES=$CPU --CDCMAKE_SYSTEM_NAME=Darwin --CDCMAKE_SYSTEM_PROCESSOR=$CPU \
    --CDGGML_NATIVE=OFF --CDGGML_AVX=ON --CDGGML_AVX2=ON --CDGGML_FMA=ON --CDGGML_F16C=ON --CDGGML_BMI2=ON \
    --CDGGML_METAL=OFF --CDGGML_OPENMP=OFF
fi
npx cmake-js rebuild --arch "$ARCH" -C --CDTO_PACKAGE=ON "$@"
test "$(/usr/bin/lipo -archs build/Release/index.node)" = "$CPU"
mkdir -p "$ROOT/vendor/whisper/darwin-$ARCH"
cp build/Release/index.node "$ROOT/vendor/whisper/darwin-$ARCH/index.node"
shasum -a 256 "$ROOT/vendor/whisper/darwin-$ARCH/index.node"
