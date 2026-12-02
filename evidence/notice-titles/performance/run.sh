#!/bin/bash
set -eu
repo="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
out="$2"
mkdir -p "$out"
cp "$(dirname "$0")/benchmark.mts" "$repo/apps/server/.notice-perf.mts"
cd "$repo/apps/server"
BENCH_DB="$out/$3.sqlite" BENCH_OUTPUT="$out/$3.json" BENCH_WRITES="$4" node --disable-warning=ExperimentalWarning --experimental-transform-types .notice-perf.mts >"$out/$3.log" 2>&1
