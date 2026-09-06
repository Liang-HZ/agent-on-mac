#!/bin/bash
# 「浏览器里的原生外壳」这一栈的 fixture：用一个**独立 profile** 的 Chrome 打开共用的
# mxpage.html。独立 profile 是必须的——用户自己的 Chrome 开着，绝不能碰它的窗口和登录态。
# --app= 起的是无地址栏窗口，于是 AX 树里除了外壳就只有网页内容，正好是要测的那一层。
# 没有构建产物；profile 目录在 $TMPDIR 下，退出时由调用方删。
set -euo pipefail
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PAGE="$(cd "$(dirname "$0")/.." && pwd)/mxpage.html"
PROFILE="${1:-${TMPDIR:-/tmp}/aom-mx-chrome}"
mkdir -p "$PROFILE"
exec "$CHROME" \
  --user-data-dir="$PROFILE" \
  --no-first-run --no-default-browser-check --disable-features=Translate \
  --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
  --window-position=700,60 --window-size=700,900 \
  --app="file://$PAGE"
