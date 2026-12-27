#!/bin/bash
# Runs the integration suite on every combination CI runs, one after
# another, and prints one result line per combination.
#
# Usage: npm run test:integration:matrix [-- <vitest arguments>]
#
# The arguments go to every run, for example one test file. With RMB_MATRIX_RMW
# set to a middleware (rmw_zenoh_cpp), only its combinations run.
#
# Distros come from docker/bridge-versions.lock, each on the default
# middleware and on Zenoh. Cyclone DDS runs on Jazzy only, as in the
# integration job of .github/workflows/ci.yml; keep the two lists in step.
# Each run's full output goes to a log file in a folder printed on the first
# line, so a run stopped partway still says where its logs are. A row whose
# Docker image failed to build says so instead of "no test summary".
# Beside each log, a .load.log holds the host load and the running containers at
# the start and end of that run, so a timeout can be told apart from a busy
# machine after the fact.
# Stopped by SIGINT or SIGTERM (Ctrl-C, or a stop sent to the script or its
# process group), it stops the run in progress and takes that row's fixture
# down, as the suite's own teardown would; RMB_INTEGRATION_KEEP=1 leaves it up.
set -u

load_snapshot() {
  echo "== $1 $(date '+%H:%M:%S')"
  uptime
  docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' 2>&1
}

# Sends TERM to a process and everything under it, children first.
kill_tree() {
  local child
  for child in $(pgrep -P "$1"); do
    kill_tree "$child"
  done
  kill -TERM "$1" 2>/dev/null
}

run_pid=""
run_distro=""
run_rmw=""
on_stop() {
  trap - INT TERM
  # The job's pid, also when the stop lands before `run_pid=$!` has run.
  local pid="${run_pid:-$(jobs -p)}"
  if [ -n "$pid" ]; then
    kill_tree "$pid"
    wait "$pid" 2>/dev/null
  fi
  if [ -z "$run_distro" ]; then
    echo "stopped between combinations: nothing to tear down" >&2
  elif [ "${RMB_INTEGRATION_KEEP:-}" = "1" ]; then
    echo "stopped: $run_distro $run_rmw left up (RMB_INTEGRATION_KEEP=1)" >&2
  else
    echo "stopped: tearing down $run_distro $run_rmw" >&2
    # The project name helpers/fixture.ts gives this row. Vitest exits on
    # INT or TERM without running globalSetup's teardown, so the logs and the
    # down happen here.
    local compose=(docker compose -p "rmb-integration-$run_distro-${run_rmw//_/-}"
      -f "$here/docker/compose.yaml")
    RMB_ROS_DISTRO="$run_distro" RMB_RMW="$run_rmw" "${compose[@]}" \
      logs --no-color --timestamps >"$logs/$run_distro-$run_rmw.containers.log" 2>&1
    RMB_ROS_DISTRO="$run_distro" RMB_RMW="$run_rmw" "${compose[@]}" \
      down -v --remove-orphans >&2
    echo "container logs: $logs/$run_distro-$run_rmw.containers.log" >&2
  fi
  exit "$1"
}
trap 'on_stop 130' INT
trap 'on_stop 143' TERM

here="$(cd "$(dirname "$0")" && pwd)"
lock="$here/docker/bridge-versions.lock"
[ -f "$lock" ] || { echo "run-matrix.sh: $lock not found" >&2; exit 1; }
tmp="${TMPDIR:-/tmp}"
logs="$(mktemp -d "${tmp%/}/rmb-integration-matrix.XXXXXX")" ||
  { echo "run-matrix.sh: cannot create a log folder in $tmp" >&2; exit 1; }
echo "logs: $logs"

combos=()
for distro in $(awk '$2 == "base" { print $1 }' "$lock"); do
  combos+=("$distro rmw_fastrtps_cpp")
done
combos+=("jazzy rmw_cyclonedds_cpp")
for distro in $(awk '$2 == "base" { print $1 }' "$lock"); do
  combos+=("$distro rmw_zenoh_cpp")
done

only="${RMB_MATRIX_RMW:-}"
failed=0
ran=0
for combo in "${combos[@]}"; do
  read -r distro rmw <<<"$combo"
  [ -z "$only" ] || [ "$rmw" = "$only" ] || continue
  ran=1
  log="$logs/$distro-$rmw.log"
  load_snapshot start >"$logs/$distro-$rmw.load.log"
  # In the background and waited on, so a stop is handled at once rather
  # than when the row ends.
  run_distro="$distro"
  run_rmw="$rmw"
  RMB_ROS_DISTRO="$distro" RMB_RMW="$rmw" npm run --silent test:integration -- "$@" >"$log" 2>&1 &
  run_pid=$!
  if wait "$run_pid"; then
    result="ok  "
  else
    result="FAIL"
    failed=1
  fi
  run_pid=""
  run_distro=""
  run_rmw=""
  load_snapshot end >>"$logs/$distro-$rmw.load.log"
  summary=$(sed -E 's/\x1b\[[0-9;]*m//g' "$log" | grep -E '^ +Tests +' | tail -1 | sed -E 's/^ +//')
  # The fixture's own error line (helpers/fixture.ts, composeUp), present
  # whatever Docker printed and also when the build hit its timeout.
  if [ -z "$summary" ] && grep -q "Building the $distro bridge image failed" "$log"; then
    summary="image build failed, see $log"
  fi
  printf '%s %-8s %-19s %s\n' "$result" "$distro" "$rmw" "${summary:-no test summary, see $log}"
done

if [ "$ran" = 0 ]; then
  echo "run-matrix.sh: no combination runs on \"$only\"; RMB_MATRIX_RMW is one of:" \
    "$(printf '%s\n' "${combos[@]}" | awk '{ print $2 }' | sort -u | xargs)" >&2
  exit 1
fi
exit "$failed"
