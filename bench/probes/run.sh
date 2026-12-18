#!/bin/bash
# usage: run.sh <label> <outdir> <cmd...>
# Takes the shared benchmark lock (retry 10 s, up to 45 min), then waits for a quiet machine: with the optional 'idle-cores'
# helper on PATH, up to 900 s for a load below 0.8 per core (no pinning, so it also works on macOS); without it, only the
# load average is recorded in the log. Runs the command, always releases the lock,
# writes <outdir>/<label>.{jsonl,log,rc}.
label="$1"; out="$2"; shift 2
here=$(cd "$(dirname "$0")" && pwd)
work=${BENCH_WORK:-$here/../.work}  # scratch root, default bench/.work (git-ignored)
mkdir -p "$work" "$out"
lock=$work/bench.lock
got=0
for i in $(seq 270); do
  if mkdir "$lock" 2>/dev/null; then got=1; break; fi
  sleep 10
done
if [ $got -ne 1 ]; then echo "lock not acquired" > "$out/$label.log"; echo rc=99 > "$out/$label.rc"; exit 99; fi
trap 'rmdir "$lock"' EXIT
if command -v idle-cores > /dev/null 2>&1; then
  idle-cores -n 2 --check --no-pin --wait 900 > "$out/$label.log" 2>&1
  chk=$?
  echo "idle-check rc=$chk load=$(uptime | sed 's/.*averages: //')" >> "$out/$label.log"
  if [ $chk -ne 0 ]; then echo "rc=98" > "$out/$label.rc"; echo "not run: load never dropped below 0.8/core" >> "$out/$label.log"; exit 98; fi
  idle-cores -n 2 --no-pin --nice 0 -- "$@" > "$out/$label.jsonl" 2>> "$out/$label.log"
else
  echo "no idle-cores helper; load=$(uptime | sed 's/.*averages: //')" > "$out/$label.log"
  "$@" > "$out/$label.jsonl" 2>> "$out/$label.log"
fi
rc=$?
echo "rc=$rc" > "$out/$label.rc"
exit $rc
