#!/bin/bash
# Full measurement matrix. usage: run-all.sh <local|8g>
# Needs: loader revisions extracted by extract-core.ts into $SC/rev (docs/design-search-index.md, section 8), corpora under $S/synth-8g.
set -u
# Scratch root for corpora, locks and results: $BENCH_WORK, default bench/.work in the repository (git-ignored).
HERE=$(cd "$(dirname "$0")" && pwd)
S=${BENCH_WORK:-$HERE/../.work}
SC=$S/baseline
export BENCH_WORK=$S
REAL=${REAL_SESSIONS:-$HOME/.pi/agent/sessions}   # the real corpus used by the "local" scale
scale=${1:?local|8g}
if [ "$scale" = local ]; then N=10; TO=180000; CORPORA="real:$REAL synth1x:$S/synth-8g/1x"; elif [ "$scale" = 1x ]; then N=10; TO=180000; CORPORA="synth1x:$S/synth-8g/1x"; scale=local1x; else N=3; TO=1200000; CORPORA="synth8g:$S/synth-8g/8g"; fi
OUT=$SC/results/$scale.jsonl
set -e
for c in $CORPORA; do
  name=${c%%:*}; root=${c#*:}
  run() { node "$HERE/run.ts" "$OUT" "$N" "$TO" "$@"; }
  run total-sync  $SC/rev/b5a4600.core.ts "$root" "b5a4600/$name"
  run total-lazy  $SC/rev/848e078.core.ts "$root" "848e078/$name"
  run total-async $SC/rev/f799c67.core.ts "$root" "f799c67/$name"
  run phases      $SC/rev/f799c67.core.ts "$root" "phases/$name" 900000
  run stat        - "$root" "stat/$name"
  run tail        - "$root" "tail/$name"
done
echo done
