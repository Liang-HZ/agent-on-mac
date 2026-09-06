#!/bin/zsh
# 2026-09-05 本机 macOS 14.5：Peekaboo 实测
# 用法：./run-peekaboo.sh
# 前置：swiftc -O -o front ../no-foreground/front.swift
#      npm i @steipete/peekaboo @steipete/peekaboo-mcp@2.0.3  （装在 ~/aom-prior-art，不进系统）
set -u
HERE=${0:a:h}
PB2=~/aom-prior-art/node_modules/@steipete/peekaboo-mcp/peekaboo   # 2.0.3，只有截图/视觉
PB4=~/aom-prior-art/node_modules/@steipete/peekaboo/peekaboo       # 4.3.0，带 see/click/type
OUT=$HERE/peekaboo-$(date +%Y%m%d-%H%M%S).log
exec > >(tee -a "$OUT") 2>&1

echo "### 环境"; sw_vers | tr '\n' ' '; echo
echo "### A. 4.3.0 能不能跑（最低系统版本）"
$PB4 --version; echo "exit=$?"

echo "### B. 2.0.3 能力面"
$PB2 --version; $PB2 list permissions

echo "### C. 后台拉起 TextEdit（open -g，不激活）"
open -g -a TextEdit; sleep 2
PID=$(pgrep -x TextEdit | head -1); echo "TextEdit pid=$PID"

echo "### D. 前台采样器旁观 8 秒，其间 peekaboo 抓 TextEdit 窗口"
$HERE/front 8 &
SAMP=$!
sleep 1
$PB2 image --app TextEdit --path /tmp/aom-pa-textedit.png --format png
ls -la /tmp/aom-pa-textedit.png
$PB2 list windows --app TextEdit
wait $SAMP

echo "### E. 收尾"
[ -n "$PID" ] && kill -TERM "$PID" && echo "killed $PID"
rm -f /tmp/aom-pa-textedit.png
echo "日志：$OUT"
