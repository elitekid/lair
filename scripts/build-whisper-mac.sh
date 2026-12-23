#!/bin/sh
# Rebuild the Mac arm64 whisper.cpp Node addon (@fugood/whisper.node 1.1.3) with the compute window patch
# and replace vendor/whisper/darwin-arm64/index.node.
# Requires git, Node, npm, Xcode command line tools and cmake (install with `uv tool install cmake`).
# Match upstream scripts/build-macos.sh except for lowering the deployment target from 15.0 to 13.3.
# macOS 13 and 14 cannot load a 15.0 build. CPU matrix multiplication (Accelerate cblas_sgemm) requires 13.3.
set -eu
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
npx cmake-js rebuild -C --CDTO_PACKAGE=ON "--CDCMAKE_CXX_FLAGS_RELEASE=-O3 -DNDEBUG $MAP"
cp build/Release/index.node "$ROOT/vendor/whisper/darwin-arm64/index.node"
shasum -a 256 "$ROOT/vendor/whisper/darwin-arm64/index.node"
