#!/bin/sh
# Rebuild the Linux x64 whisper.cpp Node CPU addon (@fugood/whisper.node 1.1.3) with the compute window patch
# and AVX2, then replace vendor/whisper/linux-x64/index.node.
# Run it in a Rocky Linux 9 container. The addon then needs glibc 2.34 and libstdc++ 3.4.29, no newer than the npm
# builds (3.4.30):
#   docker run --rm -v "$PWD":/lair rockylinux:9 sh /lair/scripts/build-whisper-linux.sh
# The npm CPU build has no SIMD at all (over nine minutes for 4 s of speech on two cores). Enable AVX2, FMA,
# F16C and BMI2 as in scripts/build-whisper-windows.ps1. This addon crashes without AVX2, so the app leaves it
# out on such a CPU.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
dnf -q -y module enable nodejs:22
dnf -q -y install git gcc-c++ make cmake nodejs npm
# Errors (__FILE__) embed the source path. Use a fixed directory and map it to whisper.node, as the Mac build does.
WORK=/tmp/whisper-node-build
rm -rf "$WORK"
git clone --quiet --depth 1 --branch 1.1.3 --recurse-submodules --shallow-submodules \
  https://github.com/mybigday/whisper.node.git "$WORK/src"
cd "$WORK/src"
git apply "$ROOT/vendor/whisper/whisper-node-audio-ctx.patch"
npm install --ignore-scripts --no-audit --no-fund
export CMAKE_BUILD_PARALLEL_LEVEL="$(nproc)"
MAP="-ffile-prefix-map=$WORK/src=whisper.node"
export CFLAGS="$MAP" CXXFLAGS="$MAP"
# cmake-js sets CMAKE_CXX_FLAGS directly, ignoring CXXFLAGS. Append to the C++ Release flags.
# whisper.node takes the processor name from NODE_ARCH. ggml does not know "x64" and then builds without any SIMD,
# so name it x86_64.
npx cmake-js rebuild --arch x64 --CDNODE_ARCH=x86_64 "--CDCMAKE_CXX_FLAGS_RELEASE=-O3 -DNDEBUG $MAP" \
  --CDGGML_NATIVE=OFF --CDGGML_AVX=ON --CDGGML_AVX2=ON --CDGGML_FMA=ON --CDGGML_F16C=ON --CDGGML_BMI2=ON \
  --CDGGML_OPENMP=OFF
strip --strip-unneeded build/Release/index.node
mkdir -p "$ROOT/vendor/whisper/linux-x64"
cp build/Release/index.node "$ROOT/vendor/whisper/linux-x64/index.node"
sha256sum "$ROOT/vendor/whisper/linux-x64/index.node"
