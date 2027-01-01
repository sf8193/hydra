#!/bin/sh
# Runs the suite as CI does (same bun, flags and env), so a local result and CI's agree.
# Arguments pass through: scripts/test.sh daemon/__tests__/x.test.ts
#
# Bun's child processes inherit the environment bun started with, not the preload's later edits
# to process.env, so everything below has to be in place before bun starts. test-setup.ts refuses
# to run without the tmux and launchd guards.

# The pinned bun (.tool-versions), which CI installs and the daemon runs too. Putting its directory
# first on PATH makes every bun a test spawns the same one: a spawn handed no env resolves its command
# against the PATH bun started with, not later edits to process.env.PATH (Bun.spawn and Bun.which on
# 1.3.14 and 1.4.4, child_process on 1.3.14), so a PATH set inside the run would not reach it.
want=$(sed -n 's/^bun[[:space:]][[:space:]]*\([^[:space:]]*\).*/\1/p' "$(dirname "$0")/../.tool-versions") || exit 1
[ -n "$want" ] || { echo "scripts/test.sh: .tool-versions pins no bun" >&2; exit 1; }
if [ "$(bun --version 2>/dev/null)" != "$want" ]; then
  home=$(asdf where bun "$want" 2>/dev/null) && PATH="$home/bin:$PATH"
fi
if [ "$(bun --version 2>/dev/null)" != "$want" ]; then
  echo "scripts/test.sh: the suite runs on bun $want (.tool-versions), as CI does; PATH has $(bun --version 2>/dev/null || echo none). Install it (asdf install bun $want) or put it first on PATH." >&2
  exit 1
fi

# Clear inherited hydra/platform session env vars so tests run against defaults, not the caller's live session
# (e.g. a spawned session leaks HYDRA_MODEL into model-name assertions). Keep explicit test opt-in knobs.
for _v in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
  case "$_v" in
    HYDRA_TEST_*|HYDRA_LIVE_*|HYDRA_*_E2E|HYDRA_*_E2E_*|HYDRA_REAL_*|HYDRA_OMP_BIN|HYDRA_AGY_BIN|HYDRA_CODEX_BIN) ;;
    HYDRA_*|DAEMON_SOCK|CHAT_PLATFORM|CLAUDE_CODE_PLUGIN_DIRS|DISCORD_*|SLACK_*|SPAWN_CWD|DEFAULT_SESSION*) unset "$_v" ;;
  esac
done
unset _v

# infra/config.ts exits without a bot token; a dummy one also keeps a session's real token out of
# the run. A set channel skips config's network lookup of the default one.
export DISCORD_BOT_TOKEN=test-token DEFAULT_SESSION_CHANNEL=000000000000000000
# Claude sign-in tokens stay out too (docs/claude-token.md): a session on the fallback carries one, launch lines are compared
# whole, and a fallback token set would have each Claude launch read the real login's status.
unset CLAUDE_CODE_OAUTH_TOKEN HYDRA_FALLBACK_OAUTH_TOKEN

# Give the run its own short temp dir so isolated workers never scan a shared $TMPDIR full of leftovers,
# and so every leftover folder is removed when the run ends (also on failure or Ctrl-C). Keeping it under
# /tmp keeps Unix socket paths well below macOS's ~104-char limit. If HYDRA_TEST_STATE_DIR is set, keep
# the caller's TMPDIR so testStateDirRefusal still recognizes that override.
uid=$(id -u)
kill_run_tmux() {
  _root=$1
  [ -S "$_root/t/tmux-$uid/default" ] && tmux -S "$_root/t/tmux-$uid/default" kill-server 2>/dev/null || true
  for _sock in "$_root"/hydra-test-*/tmux/tmux-"$uid"/default; do
    [ -S "$_sock" ] && tmux -S "$_sock" kill-server 2>/dev/null || true
  done
}
# Sweep /tmp/ht-?????? leftovers older than a day owned by this user (e.g. from kill -9), stopping each exact tmux socket first.
find /tmp/ -maxdepth 1 -type d -user "$uid" -name 'ht-??????' -mtime +0 2>/dev/null | while IFS= read -r stale; do
  [ -n "$stale" ] || continue
  kill_run_tmux "$stale"
  rm -rf "$stale"
done
# Capture and validate optional shard count up front so it does not leak into bun test or spawned children.
shard_total="${HYDRA_TEST_SHARD_TOTAL:-}"
unset HYDRA_TEST_SHARD_TOTAL
if [ -n "$shard_total" ]; then
  case "$shard_total" in
    *[!0-9]*|0*) echo "scripts/test.sh: HYDRA_TEST_SHARD_TOTAL must be a positive integer, got '$shard_total'" >&2; exit 1 ;;
  esac
fi
# Never inherit a caller's page cache or shared Chrome socket (e.g. when HYDRA_TEST_STATE_DIR is set).
unset HYDRA_TEST_PAGE_CACHE HYDRA_TEST_CHROME_WS
run_tmp=""
if [ -z "${HYDRA_TEST_STATE_DIR:-}" ]; then
  run_tmp=$(mktemp -d /tmp/ht-XXXXXX) || exit 1
  dir="$run_tmp/t"
  mkdir -p "$dir" || { rm -rf "$run_tmp"; exit 1; }
  export TMPDIR="$run_tmp"
  # Cache buildPage() once per ephemeral run dir (deleted on exit; lazy-populated on first web test call).
  export HYDRA_TEST_PAGE_CACHE="$run_tmp/built-page.html"
else
  # A private socket alone isn't enough: a personal tmux.conf can load plugins
  # and use an inherited TMUX_SOCKET to change the user's running server.
  dir=$(mktemp -d "${TMPDIR:-/tmp}/hydra-tmux-XXXXXX") || exit 1
fi
chrome_pid=""
stop_chrome() {
  if [ -n "$chrome_pid" ]; then
    kill "$chrome_pid" 2>/dev/null || true
    wait "$chrome_pid" 2>/dev/null || true
    chrome_pid=""
  fi
}
cleanup() {
  stop_chrome
  if [ -n "$run_tmp" ]; then
    kill_run_tmux "$run_tmp"
    rm -rf "$run_tmp"
  else
    [ -S "$dir/tmux-$uid/default" ] && tmux -S "$dir/tmux-$uid/default" kill-server 2>/dev/null || true
    rm -rf "$dir"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Parse flags once (honoring mandatory-value flags) for both shared-Chrome gating and parallel/timings defaults.
root=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
t0=$(date +%s)
need_chrome=0
has_targets=0
has_parallel=0
has_timings=0
skip_next=0
for arg in "$@"; do
  if [ "$skip_next" -eq 1 ]; then skip_next=0; continue; fi
  case "$arg" in
    --parallel|--parallel=*) has_parallel=1 ;;
    --timings=*) has_timings=1 ;;
    --timings) has_timings=1; skip_next=1 ;;
    -t|--test-name-pattern|--preload|--timeout|--max-concurrency|--shard|--rerun-each|--seed|--retry|--parallel-delay|--reporter|--reporter-outfile|--coverage-reporter|--coverage-dir|--path-ignore-patterns) skip_next=1 ;;
    -*) ;;
    .|./|*browser-*|web|./web|web/|./web/|web/__tests__|./web/__tests__|web/__tests__/|./web/__tests__/) need_chrome=1; has_targets=1 ;;
    *) has_targets=1 ;;
  esac
done
unset skip_next
[ "$has_targets" -eq 0 ] && need_chrome=1
# Uses a function so `set --` preserves the script's "$@" without word-splitting spaces inside Chrome paths.
launch_shared_chrome() {
  _cdir="${run_tmp:-$dir}/chrome-profile"
  _clog="${run_tmp:-$dir}/chrome.log"
  if ! _argv=$(bun "$root/scripts/web-browser.ts" --print-launch "$_cdir"); then
    echo "scripts/test.sh: warning: web-browser.ts --print-launch failed; falling back to per-file Chrome" >&2
    unset _argv _cdir _clog
    return 0
  fi
  if [ -z "$_argv" ]; then
    unset _argv _cdir _clog
    return 0
  fi
  mkdir -p "$_cdir" || exit 1
  _ifs_set=${IFS+1}
  _old_ifs=${IFS-}
  _noglob=0
  case "$-" in *f*) _noglob=1 ;; esac
  IFS='
'
  set -f
  set -- $_argv
  if [ -n "$_ifs_set" ]; then IFS=$_old_ifs; else unset IFS; fi
  [ "$_noglob" -eq 0 ] && set +f
  "$@" </dev/null >/dev/null 2>"$_clog" &
  chrome_pid=$!
  ws_url=""
  _i=0
  while [ "$_i" -lt 100 ]; do
    ws_url=$(grep -Eo 'ws://127\.0\.0\.1:[0-9]+/devtools/browser/[^[:space:]]+' "$_clog" 2>/dev/null | head -n 1)
    [ -n "$ws_url" ] && break
    kill -0 "$chrome_pid" 2>/dev/null || break
    sleep 0.05
    _i=$((_i + 1))
  done
  if [ -n "$ws_url" ]; then
    export HYDRA_TEST_CHROME_WS="$ws_url"
  else
    echo "scripts/test.sh: warning: shared Chrome did not report DevTools URL; falling back to per-file Chrome" >&2
    stop_chrome
  fi
  unset _i _ifs_set _old_ifs _noglob _argv _cdir _clog ws_url
}
[ "$need_chrome" -eq 1 ] && launch_shared_chrome
unset TMUX TMUX_PANE TMUX_SOCKET TMUX_PROGRAM TMUX_CONF TMUX_CONF_LOCAL TMUX_PLUGIN_MANAGER_PATH
if tmux_bin=$(command -v tmux); then
  ln -s "$tmux_bin" "$dir/tmux.real" || exit 1
  printf '%s\n' '#!/bin/sh' 'exec "$0.real" -f /dev/null "$@"' > "$dir/tmux" || exit 1
  chmod +x "$dir/tmux" || exit 1
  export PATH="$dir:$PATH"
fi
# HYDRA_NO_LAUNCHD: no test, nor any CLI a test spawns, may register with the real launchd (cli/jobs.ts launchdIO).
# --parallel: run test files across worker processes (implies --isolate: each file in a fresh global scope, so no
# file's mocks or module state leak into the next). Cap default workers at 6 to avoid macOS exec-scan contention on
# busy hosts while still running the suite in parallel; override via HYDRA_TEST_WORKERS or explicit --parallel=N.
# --timings: start the slowest files (e.g. server-sandbox.test.ts) at t=0 so no straggler extends the tail.
extra=""
if [ "$has_parallel" -eq 0 ]; then
  workers=${HYDRA_TEST_WORKERS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 4)}
  if [ -z "${HYDRA_TEST_WORKERS:-}" ] && [ "$workers" -gt 6 ] 2>/dev/null; then workers=6; fi
  extra="--parallel=$workers"
fi
if [ "$has_timings" -eq 0 ] && [ -f "$root/scripts/test-timings.json" ]; then
  TMUX_TMPDIR=$dir HYDRA_NO_LAUNCHD=1 bun test ${extra:+"$extra"} --timings="$root/scripts/test-timings.json" "$@"
else
  TMUX_TMPDIR=$dir HYDRA_NO_LAUNCHD=1 bun test ${extra:+"$extra"} "$@"
fi
status=$?
if [ "$status" -eq 0 ]; then
  if [ "$#" -eq 0 ]; then
    bun "$root/scripts/check-test-speed.ts" --elapsed-sec "$(($(date +%s) - t0))"
    status=$?
  elif [ -n "$shard_total" ]; then
    bun "$root/scripts/check-test-speed.ts" --elapsed-sec "$(($(date +%s) - t0))" --total "$shard_total"
    status=$?
  fi
fi
exit $status
