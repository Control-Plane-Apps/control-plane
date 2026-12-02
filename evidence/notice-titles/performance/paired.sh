#!/bin/bash
set -eu
candidate="$1"
baseline="$2"
out="$3"
shift 3
mkdir -p "$out"
cp "$(dirname "$0")/paired.mts" "$candidate/apps/server/.notice-perf.mts"
cd "$candidate/apps/server"
for label in "$@"; do
 case "$label" in *write*) writes=1;; *) writes=0;; esac
 case "$label" in *-2|*-4) reverse=1;; *) reverse=0;; esac
 BENCH_REVERSE="$reverse" BENCH_DB="$out/$label.sqlite" BENCH_BASE="$baseline" BENCH_OUTPUT="$out/$label.json" BENCH_WRITES="$writes" node --disable-warning=ExperimentalWarning --experimental-transform-types .notice-perf.mts >"$out/$label.log" 2>&1
done
