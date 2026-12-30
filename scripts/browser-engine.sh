#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
build=$PWD/build-browser
sysroot=$build/deps/OrcaSlicer_dep
prefix=$sysroot/usr/local
flags='-pthread -msimd128 -fwasm-exceptions'
source .github/scripts/build/engine-common.sh
wasm=(-G Ninja -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags")
export CMAKE_BUILD_PARALLEL_LEVEL=${CMAKE_BUILD_PARALLEL_LEVEL:-4}

emcmake cmake -S engine/deps -B "$build/deps" "${wasm[@]}" -DCMAKE_BUILD_TYPE=Release \
  -DTOOLCHAIN_PREFIX=wasm32-unknown-emscripten -DORCA_BUILD_CC="$(command -v "${CC_FOR_BUILD:-cc}")" \
  -DCMAKE_EXE_LINKER_FLAGS="$flags -sPTHREAD_POOL_SIZE=4"
cmake --build "$build/deps" --target deps --parallel 2

emcmake cmake -S engine -B "$build/engine" "${wasm[@]}" "${common[@]}" \
  -DSLIC3R_STATIC=ON -DMCUT_BUILD_WITH_COMPUTE_HELPER_THREADPOOL=OFF \
  -DCMAKE_PREFIX_PATH="$prefix" -DCMAKE_FIND_ROOT_PATH="$sysroot" \
  -DZLIB_LIBRARY="$prefix/lib/libz.a" -DZLIB_INCLUDE_DIR="$prefix/include"
cmake --build "$build/engine" --target nonplanar_slice_tool
