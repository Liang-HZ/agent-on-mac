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

[ -x bin/axd ] || ./scripts/build.sh

BG_ONLY=0
[ "${1:-}" = "--bg" ] && BG_ONLY=1

# Suites that never take the foreground. Keep this list honest: if a suite starts
# activating something, move it out rather than quietly degrading --bg.
BG_SUITES="smoke installer primitives overview reach seam script bgpointer e2e-controls resilience efficiency trace tiering destructive contention continuity untrusted appconsent"
FG_SUITES="e2e takeover tapstall multidisplay focus intercept"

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
  pkill -f aom-blindwindows 2>/dev/null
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
done
cleanup

if [ "$failed" -gt 0 ]; then
  echo "
$failed suite(s) FAILED:$failed_names"
  echo "per-suite output kept in $LOGDIR"
  for s in $failed_names; do
    echo "--- $s ---"
    grep -E "^FAIL|^[0-9]+ failed|failure\(s\)" "$LOGDIR/$s.log" | head -10
  done
  exit 1
fi
rm -rf "$LOGDIR"
echo "
all suites green"
