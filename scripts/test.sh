#!/bin/bash
# Run every suite in order. Suites share real apps, so each one starts from a
# clean slate — a leftover fixture process or TextEdit window from the previous
# suite is enough to make the next one fail.
#
# TWO MODES, because most of this suite has no business taking the machine away
# from whoever is using it:
#
#   ./scripts/test.sh          full run. Includes the suites that MUST hold the
#                              foreground, and says so before it starts.
#   ./scripts/test.sh --bg     background-safe subset only. Nothing in it ever
#                              becomes frontmost, so you can keep working.
#
# Measured foreground occupancy (sampled every 250ms across a run): the full set
# used to sit in front for ~64% of its wall time. Most of that was accidental —
# three suites launched the fixture as a REGULAR app out of habit and were moved
# to accessory, going 89%/92%/46% -> 0%/0%/0% with every assertion intact.
#
# What genuinely needs the front, and why it cannot be fixed away:
#   takeover, tapstall — they assert that the USER's keystrokes are suppressed,
#                        and that block is scoped by design to "the locked app is
#                        frontmost". Not in front, and the thing under test does
#                        not happen at all.
#   e2e                — drives real TextEdit/Calculator, and document-level
#                        shortcuts (cmd+s) require micro-activation by macOS.
#
# The full run stays the DEFAULT on purpose. Making --bg the default would mean
# the safety-critical suites quietly stop running for anyone who just types
# `npm test`, which is exactly how a keyboard block ships broken.
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

[ -x bin/axd ] || ./scripts/build.sh

# ---------------------------------------------------------------------------
# PREFLIGHT
#
# Everything below runs before the first suite, and exists because of one day:
# 2026-09-01, when thirteen suites went red at once with `no_windows: aom-fixture
# … exposes none of them`, stayed red for minutes, and went green again with the
# code untouched. Hours went into the code. The code was fine.
#
# The rule these three checks share: a run that cannot produce a trustworthy
# result must say so and stop, not produce an untrustworthy one. A red suite is a
# claim about the product, and a claim the environment forced is a false one.
#
# What each check rests on differs, and the difference is worth keeping straight:
#   lock (1)     MEASURED that day, and reproduced: a second run in a sibling
#                worktree, and a direct demonstration that one run's cleanup kills
#                the other's fixtures. See test/axflake.mjs and the commit message.
#   session (2)  the lock-screen failure was observed on 2026-08-31, but was NOT
#                reproduced here — reproducing it honestly means taking the
#                machine away from whoever is using it. The system log for
#                2026-09-01 11:30–12:20 shows no lock, screensaver or display
#                sleep at all, so it was NOT that day's cause. This check is
#                defensive; only its handling is covered by tests, via a seam.
#   stale (3)    reproduced directly: a leftover fixture is found and killed, and
#                a running axd is correctly left alone.
# ---------------------------------------------------------------------------

# --- 1. one run per machine -------------------------------------------------
# Two runs in parallel do not merely go slower. `cleanup` below, and several
# suites directly, pkill the fixtures BY NAME — so the run that starts second
# kills the first run's fixtures out from under its assertions, and both runs
# report failures that belong to neither.
#
# Measured that day, from the system log: a run in this checkout overlapped a run
# in a sibling worktree (aom-query-seam-hittest) for several minutes; both were
# launching aom-fixture / aom-blindwindows / aom-seamfixture against the same
# WindowServer and the same process names.
#
# The lock is a directory because mkdir is atomic everywhere this runs, and it
# lives at a FIXED path rather than under $TMPDIR so that two checkouts of this
# repo — which is exactly the case that bit — cannot each get their own. A lock
# whose owner is gone is taken over: a stale lock that blocks every future run
# would be worse than no lock.
#
# (A concurrency lock was independently in progress in the main checkout when
# this was written; the idea that a lock is needed at all is theirs. This is a
# separate implementation, and adds the wait rather than failing outright.)
LOCK="/tmp/agent-on-mac-test.lock"
LOCK_WAIT_S="${AOM_TEST_LOCK_WAIT_S:-180}"
lock_held=0
waited=0
while [ "$lock_held" = "0" ]; do
  if mkdir "$LOCK" 2>/dev/null; then
    lock_held=1
    break
  fi
  OWNER=$(cat "$LOCK/pid" 2>/dev/null || echo "")
  OWNER_WHERE=$(cat "$LOCK/where" 2>/dev/null || echo "unknown checkout")
  if [ -z "$OWNER" ] || ! kill -0 "$OWNER" 2>/dev/null; then
    echo "preflight: taking over a stale lock (pid ${OWNER:-unknown} from $OWNER_WHERE is gone)"
    rm -rf "$LOCK"
    continue
  fi
  if [ "$waited" = "0" ]; then
    echo "preflight: another test run holds the machine — pid $OWNER, in $OWNER_WHERE."
    echo "  Running two at once makes them kill each other's fixtures; the failures that"
    echo "  come out of that are about the collision, not about the product."
    echo "  Waiting up to ${LOCK_WAIT_S}s for it to finish. (Ctrl-C to give up;"
    echo "  if you are certain that run is gone: rm -rf $LOCK)"
  fi
  if [ "$waited" -ge "$LOCK_WAIT_S" ]; then
    echo "preflight: gave up after ${LOCK_WAIT_S}s — the other run (pid $OWNER) is still going."
    echo "  Nothing was run. This is not a test failure."
    exit 2
  fi
  sleep 5
  waited=$((waited + 5))
done
echo $$ > "$LOCK/pid"
echo "$REPO" > "$LOCK/where"
trap 'rm -rf "$LOCK"' EXIT INT TERM
[ "$waited" -gt 0 ] && echo "preflight: lock acquired after ${waited}s."

# --- 2. the screen must be unlocked -----------------------------------------
# With the screen locked (or this login session off the console), WindowServer
# stops serving the accessibility tree: EVERY app reads as empty and region
# screenshots fail. A run started into that state does not test anything — it
# produces a wall of red that describes the lock screen.
#
# axd answers this in one round trip; `axUsable` is false exactly when the tree
# cannot be trusted, and `axUnusableReason` says which of the two it is.
AX_HEALTH=$(echo '{"id":1,"cmd":"health"}' | ./bin/axd 2>/dev/null)
case "$AX_HEALTH" in
  *'"axUsable":false'*|*'"axUsable": false'*)
    echo "preflight: ENVIRONMENT UNAVAILABLE — the accessibility tree is not being served."
    echo "$AX_HEALTH" | tr ',' '\n' | grep -i 'axUnusableReason\|screenLocked\|sessionOnConsole'
    echo "  Unlock the screen (and make sure this session holds the console), then run again."
    echo "  Nothing was run. This is not a test failure."
    exit 3
    ;;
  "")
    echo "preflight: bin/axd did not answer a health check — build is broken or accessibility"
    echo "  is not granted. Nothing was run."
    exit 3
    ;;
esac

# --- 3. no leftover fixtures ------------------------------------------------
# A fixture that survived an aborted run keeps its window on screen and its name
# in the process table. The next run's `desktop_query {app:"aom-fixture"}` then
# resolves the name to whichever process the list yields first, while the window
# the assertions are about belongs to the other one — a red in a place unrelated
# to what is being tested. One of these was carrying "Steal Front Repeatedly",
# which also eats the foreground the FG suites need.
#
# The kill is deliberately timid. Two conditions must BOTH hold, because a false
# positive here kills something of the user's:
#   * the executable's basename starts with `aom-`, and
#   * its full path ends in `/bin/<that name>` — every fixture is built by a suite
#     into its own checkout's bin/.
# axd is excluded by name even though it lives there too: a running helper may
# belong to the user's live agent session, and killing it is not ours to do.
STALE=$(ps -Ao pid=,comm= | awk '
  {
    pid = $1
    # The path is everything after the pid, spaces and all — $2 alone would
    # truncate a checkout living under a directory with a space in its name and
    # then fail the /bin/ test, which fails SAFE (nothing killed) but silently.
    path = $0
    sub(/^[ \t]*[0-9]+[ \t]+/, "", path)
    n = split(path, parts, "/")
    name = parts[n]
    if (name !~ /^aom-/) next
    if (name == "axd") next
    if (path != "" && index(path, "/bin/" name) != length(path) - length("/bin/" name) + 1) next
    print pid "\t" path
  }')
if [ -n "$STALE" ]; then
  echo "preflight: leftover fixture process(es) from an earlier run — killing:"
  echo "$STALE" | sed 's/^/  /'
  STALE_PIDS=$(echo "$STALE" | cut -f1 | tr '\n' ' ')
  kill $STALE_PIDS 2>/dev/null
  sleep 1
  # SIGTERM is enough for an AppKit app that is not wedged; a wedged one is
  # exactly the kind that eats the next run, so it does not get to stay.
  kill -9 $STALE_PIDS 2>/dev/null
  sleep 1
fi

BG_ONLY=0
[ "${1:-}" = "--bg" ] && BG_ONLY=1

# Suites that never take the foreground. Keep this list honest: if a suite starts
# activating something, move it out rather than quietly degrading --bg.
BG_SUITES="smoke installer primitives overview reach seam script bgpointer e2e-controls resilience efficiency trace tiering destructive contention continuity untrusted appconsent axflake web stage"
FG_SUITES="e2e takeover tapstall multidisplay focus intercept keyhold"

if [ "$BG_ONLY" = "1" ]; then
  SUITES="$BG_SUITES"
  echo "background-safe suites only — nothing here takes the foreground."
  echo "SKIPPING: $FG_SUITES (they must hold the front to test what they test)."
  echo "Run ./scripts/test.sh with no arguments before shipping."
else
  SUITES="$BG_SUITES $FG_SUITES"
  # Say it before it happens, not after the user has already lost their typing.
  echo "full run: $FG_SUITES will take over the foreground for roughly two minutes."
  echo "Use ./scripts/test.sh --bg (npm run test:bg) if you need to keep working."
  # Suites read this to decide whether an assertion that requires the front may
  # run or must skip — see continuity's overlay check.
  export AGENT_ON_MAC_TEST_FOREGROUND=1
fi

cleanup() {
  pkill -x aom-fixture 2>/dev/null
  # -x 是精确匹配，够不到 cp 出来的副本。destructive 起 -b/-c，focus 起 -b，
  # 而 destructive 排在 focus 前面 —— 漏掉这两行，前者的残留会活到后者。
  pkill -x aom-fixture-b 2>/dev/null
  pkill -x aom-fixture-c 2>/dev/null
  pkill -f aom-blindwindows 2>/dev/null
  # axflake's wedged fixture blocks its own main thread for tens of seconds by
  # design; one that outlived its suite would make the NEXT suite's reads time out
  # and look exactly like the bug this whole branch is about.
  pkill -f aom-wedged 2>/dev/null
  # 接缝那几个同理。fixture 现在自己会拒绝"已经有同名实例在跑"（见
  # test/fixture 里的 exitIfAnotherInstanceIsRunning），所以一个活过自己套件的
  # 残留会让下一轮那个套件的 fixture 直接起不来 —— 报出来是几条不相干的断言红，
  # 不是"fixture 没起来"。漏掉任何一个名字，代价就是这个。
  pkill -f aom-seamfixture 2>/dev/null
  pkill -f aom-seamchild 2>/dev/null
  pkill -f aom-remoteseam 2>/dev/null
  pkill -f aom-remoterender 2>/dev/null
  osascript -e 'tell application "TextEdit" to close every window saving no' \
            -e 'tell application "TextEdit" to quit' 2>/dev/null
  sleep 1.2
}

# A failing run has to say WHICH suite failed. Reporting only a count means the
# information exists exactly once — in scrollback — and a run captured through
# `| tail` (or a CI job that keeps the last N lines) loses it entirely. That
# happened: a red run whose failing suite could not be identified afterwards, and
# two clean re-runs that proved nothing about it.
LOGDIR="${TMPDIR:-/tmp}/agent-on-mac-test-$$"
mkdir -p "$LOGDIR"
failed=0
failed_names=""
# 跳过必须和失败一样被数出来。跳过不是绿：环境条件（有人在用机器、前台没拿到、
# 守卫拒绝注入）会让**整段**用例静默不跑，而套件照样打印 "all passed"，全量照样
# 打印 "all suites green"。实测过一次：intercept 紧跟在 takeover 后面跑，上一个
# 套件自己注入的合成事件把空闲门槛顶住，于是它整段拦截用例一条没跑，输出是绿的。
# 一次什么都没验的全绿比一条红危险得多，因为没人会去查一条绿。
skipped_total=0
skipped_names=""
for suite in $SUITES; do
  cleanup
  printf '\n=== %s ===\n' "$suite"
  if node "test/$suite.mjs" 2>&1 | tee "$LOGDIR/$suite.log"; then
    :
  else
    failed=$((failed + 1))
    failed_names="$failed_names $suite"
  fi
  # `tee` makes the pipeline's status node's, not tee's — but only with pipefail,
  # which /bin/sh does not have. Check the marker the suites themselves print.
  if grep -qE "^[0-9]+ failed|[1-9][0-9]* failure\(s\)" "$LOGDIR/$suite.log"; then
    case " $failed_names " in
      *" $suite "*) ;;
      *)
        failed=$((failed + 1))
        failed_names="$failed_names $suite"
        ;;
    esac
  fi
  # grep -c prints "0" AND exits 1 when nothing matches, so `|| echo 0` after it
  # produced "0\n0" and `[ ... -gt 0 ]` complained "integer expression expected"
  # at the end of every clean run. Only a missing log (exit 2, nothing printed)
  # needs the fallback.
  n_skipped=$(grep -cE "^SKIP" "$LOGDIR/$suite.log" 2>/dev/null)
  n_skipped=${n_skipped:-0}
  if [ "$n_skipped" -gt 0 ]; then
    skipped_total=$((skipped_total + n_skipped))
    skipped_names="$skipped_names $suite:$n_skipped"
  fi
  # A suite just went red. Before that red is allowed to stand as a statement
  # about the product, ask the machine whether it was even in a state to answer.
  # The check is only run on failure, so a green run pays nothing for it — and a
  # run that goes red because someone locked the screen halfway through now says
  # so on the spot instead of leaving thirteen suites' worth of red for a person
  # to re-derive from a system log the next day.
  case " $failed_names " in
    *" $suite "*)
      H=$(echo '{"id":1,"cmd":"health"}' | ./bin/axd 2>/dev/null)
      case "$H" in
        *'"axUsable":false'*|*'"axUsable": false'*)
          echo ""
          echo "!!! ENVIRONMENT WENT UNAVAILABLE DURING '$suite' — the accessibility tree is"
          echo "    not being served, so every remaining suite would read every app as empty."
          echo "$H" | tr ',' '\n' | grep -i 'axUnusableReason\|screenLocked\|sessionOnConsole' | sed 's/^/    /'
          echo "    ABORTING. The failures above describe the environment, NOT the product."
          echo "    Unlock the screen and run again."
          exit 3
          ;;
      esac
      ;;
  esac
done
cleanup

report_skips() {
  [ "$skipped_total" -eq 0 ] && return
  echo ""
  echo "SKIPPED: $skipped_total 条断言这一跑没有执行 —$skipped_names"
  echo "  跳过不是绿 —— 这些断言什么都没验证。看 $LOGDIR/<suite>.log 里的 SKIP 行知道为什么。"
  echo "  上线前它们必须真的跑过一次。"
}

if [ "$failed" -gt 0 ]; then
  report_skips
  echo "
$failed suite(s) FAILED:$failed_names"
  echo "per-suite output kept in $LOGDIR"
  for s in $failed_names; do
    echo "--- $s ---"
    grep -E "^FAIL|^[0-9]+ failed|failure\(s\)" "$LOGDIR/$s.log" | head -10
  done
  exit 1
fi
if [ "$skipped_total" -gt 0 ]; then
  report_skips
  echo ""
  echo "all suites green —— 但上面那 $skipped_total 条没跑。日志留在 $LOGDIR"
  exit 0
fi
rm -rf "$LOGDIR"
echo "
all suites green"
