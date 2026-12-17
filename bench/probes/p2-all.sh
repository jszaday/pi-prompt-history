#!/bin/bash
# usage: p2-all.sh <label> <clone dir> <cache dir> <repeats> <k1> <new1> <k2> <new2>   (run under run.sh; writes JSONL to stdout)
label="$1"; dir="$2"; cache="$3"; reps="$4"; k1="$5"; n1="$6"; k2="$7"; n2="$8"
here=$(dirname "$0")
N="node --expose-gc --max-old-space-size=12000"
mkdir -p "$cache"
$N "$here/p2-cache.mjs" --phase build --dir "$dir" --cache "$cache" --label "$label" --repeats "$reps" || echo '{"error":"build failed"}'
$N "$here/p2-cache.mjs" --phase load --dir "$dir" --cache "$cache" --label "$label" --repeats "$reps" || echo '{"error":"load failed"}'
$N "$here/p2-cache.mjs" --phase warm --tag warm0 --dir "$dir" --cache "$cache" --label "$label" --repeats "$reps" || echo '{"error":"warm0 failed"}'
for fmt in blob strings store store-cap; do
  $N "$here/p2-cache.mjs" --phase mem --fmt $fmt --cache "$cache" --label "$label" || echo '{"error":"mem failed"}'
done
node "$here/p2-mutate.mjs" --dir "$dir" --k "$k1" --new "$n1" --lines 50 --seed 1
$N "$here/p2-cache.mjs" --phase warm --tag "warmK$k1" --dir "$dir" --cache "$cache" --label "$label" --repeats "$reps" || echo '{"error":"warmK failed"}'
node "$here/p2-mutate.mjs" --dir "$dir" --k "$k2" --new "$n2" --lines 50 --seed 2
$N "$here/p2-cache.mjs" --phase warm --tag "warmK$((k1+k2))" --dir "$dir" --cache "$cache" --label "$label" --repeats "$reps" || echo '{"error":"warmK2 failed"}'
