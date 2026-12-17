#!/bin/bash
# Reruns the 8g cells whose runs started above load 8 (contaminated). Gated on idle-cores --check --max-load 0.8.
set -u
# Scratch root for corpora, locks and results: $BENCH_WORK, default bench/.work in the repository (git-ignored).
HERE=$(cd "$(dirname "$0")" && pwd)
S=${BENCH_WORK:-$HERE/../.work}; SC=$S/baseline
export BENCH_WORK=$S
export BENCH_GATE=1 BENCH_DEADLINE=$(( $(date +%s) * 1000 + 1800000 ))
root=$S/synth-8g/8g; OUT=$SC/results/8g-rerun.jsonl; TO=1200000
node "$HERE/run.ts" $OUT 3 $TO total-async $SC/rev/f799c67.core.ts $root f799c67/synth8g
node "$HERE/run.ts" $OUT 3 $TO phases $SC/rev/f799c67.core.ts $root phases/synth8g 900000
node "$HERE/run.ts" $OUT 1 $TO total-lazy $SC/rev/848e078.core.ts $root 848e078/synth8g
node "$HERE/run.ts" $OUT 1 $TO stat - $root stat/synth8g
echo done
