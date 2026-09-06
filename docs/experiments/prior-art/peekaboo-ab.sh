#!/bin/zsh
# 2026-09-05 macOS 14.5：Peekaboo 2.0.3 `image --app` 会不会把目标应用拉到前台？
# A/B 受控对照：同样后台拉起 TextEdit、同样等 6s，只差中间那一次 capture。
set -u
HERE=${0:a:h}
PB2=~/aom-prior-art/node_modules/@steipete/peekaboo-mcp/peekaboo

run() {  # $1 = "capture" | "control"
  pkill -x TextEdit 2>/dev/null; sleep 1
  open -g -a TextEdit; sleep 5           # 拉起并等自激活期过去
  echo "--- $1  (前台采样 6s，第 2 秒处动作)"
  $HERE/front 6 & SAMP=$!
  sleep 2
  if [ "$1" = capture ]; then $PB2 image --app TextEdit --path /tmp/aom-ab.png --format png >/dev/null 2>&1; fi
  wait $SAMP
  pkill -x TextEdit; rm -f /tmp/aom-ab.png
}

for i in 1 2; do run control; run capture; done
