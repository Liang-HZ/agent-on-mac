#!/bin/bash
# 编 aom-mx-electron：把 npm 装下来的 Electron.app 复制成一个自己的 bundle，
# 这样 helper 的 `desktop_app {op:"open"}` 能认出它是 Electron 并带上调试端口
# （CDP 通道只对 helper 自己拉起的进程存在），栈识别也能读到 Electron Framework。
# 产物在 test/fixture/electron/dist/，已被 .gitignore 排除。
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules/electron ] || npm install --no-audit --no-fund
SRC="node_modules/electron/dist/Electron.app"
OUT="dist/aom-mx-electron.app"
rm -rf dist && mkdir -p dist
cp -R "$SRC" "$OUT"
mv "$OUT/Contents/MacOS/Electron" "$OUT/Contents/MacOS/aom-mx-electron"
rm -f "$OUT/Contents/Resources/default_app.asar"
mkdir -p "$OUT/Contents/Resources/app"
cp main.js preload.js "$OUT/Contents/Resources/app/"
cp ../mxpage.html "$OUT/Contents/Resources/app/"
cat > "$OUT/Contents/Resources/app/package.json" <<'PKG'
{ "name": "aom-mx-electron", "version": "1.0.0", "main": "main.js" }
PKG
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable aom-mx-electron" \
  -c "Set :CFBundleName aom-mx-electron" \
  -c "Set :CFBundleDisplayName aom-mx-electron" \
  -c "Set :CFBundleIdentifier org.liangai.aom-mx-electron" \
  "$OUT/Contents/Info.plist" >/dev/null
# LSUIElement：从进程一诞生就是 accessory，不进 Cmd-Tab、不进 Dock。
/usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$OUT/Contents/Info.plist" >/dev/null 2>&1 \
  || /usr/libexec/PlistBuddy -c "Set :LSUIElement true" "$OUT/Contents/Info.plist" >/dev/null
# 改过 bundle 内容之后原签名失效，Apple Silicon 上会直接起不来；重新打一个 ad-hoc 签名。
codesign --force --deep --sign - "$OUT" 2>/dev/null || codesign --force --sign - "$OUT"
echo "built $PWD/$OUT"
