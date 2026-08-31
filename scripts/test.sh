#!/bin/bash
# Run every suite in order. Suites share real apps, so each one starts from a
# clean slate — a leftover fixture process or TextEdit window from the previous
# suite is enough to make the next one fail.
set -uo pipefail
cd "$(dirname "$0")/.."

[ -x bin/axd ] || ./scripts/build.sh

cleanup() {
  pkill -f aom-fixture 2>/dev/null
  osascript -e 'tell application "TextEdit" to close every window saving no' \
            -e 'tell application "TextEdit" to quit' 2>/dev/null
  sleep 1.2
}

failed=0
for suite in smoke installer e2e e2e-controls resilience efficiency trace takeover tiering destructive tapstall contention continuity; do
  cleanup
  printf '\n=== %s ===\n' "$suite"
  node "test/$suite.mjs" || failed=$((failed + 1))
done
cleanup

if [ "$failed" -gt 0 ]; then
  echo "
$failed suite(s) FAILED"
  exit 1
fi
echo "
all suites green"
