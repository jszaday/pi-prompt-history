#!/bin/bash
# Runs the P4 and P3-at-100x probes in sequence under run.sh's lock; stops at the first failure.
# Scratch root: $BENCH_WORK, default bench/.work in the repository (git-ignored). Expects the P2 caches
# (data/cache-real, data/cache-8g) and data/real-lens.json there; results go to probes/results.
here=$(cd "$(dirname "$0")" && pwd)
work=${BENCH_WORK:-$here/../.work}
res=$work/probes/results; data=$work/probes/data
node_opts=(--expose-gc --max-old-space-size=14000)
"$here/run.sh" p4-real "$res" node "${node_opts[@]}" "$here/p4-sqlite.mjs" --cache "$data/cache-real" --db "$data/p4-real.db" --label real --scale 1x --queries 30 > /dev/null 2>&1 || exit $?
"$here/run.sh" p4-8g "$res" node "${node_opts[@]}" "$here/p4-sqlite.mjs" --cache "$data/cache-8g" --db "$data/p4-8g.db" --label synth8g --scale 8g --queries 20 > /dev/null 2>&1 || exit $?
"$here/run.sh" p3-100x-idx "$res" node "${node_opts[@]}" "$here/p3-query.mjs" --scale 100x --source synth --methods A0,B,C --queries 5 --label synth --lens "$data/real-lens.json" > /dev/null 2>&1 || exit $?
"$here/run.sh" p3-100x-A "$res" node "${node_opts[@]}" "$here/p3-query.mjs" --scale 100x --source synth --methods A --queries 3 --label synth --lens "$data/real-lens.json" > /dev/null 2>&1
