#!/bin/bash
# Experiment only. Alternating server rounds: compare.sh settled|restart ROUNDS MODE...
# Run from apps/server after `npx vp pack`. Data folder: FASTLANE_DATA, default ~/fastlane-data.
D=${FASTLANE_DATA:-$HOME/fastlane-data}; L=$(cat "$D/long"); kind=$1; rounds=$2; shift 2
unset CP_HOME CPLANE_HOME T3CODE_HOME
if [ "$kind" = settled ]; then export SEED=$D/calm.sqlite SETTLE=45; else export PHASES=warm; fi
for r in $(seq "$rounds"); do for m in "$@"; do
  echo "## $kind-$m-$r load $(cut -d' ' -f1 /proc/loadavg) $(date +%T)"
  timeout 170 node scripts/fastlane/server-bench.ts "$D" "$m" 47310 "$L" 2>&1
done; done
