#!/bin/bash
# 编 aom-mx-tauri（Tauri v2 栈的矩阵 fixture）。前端就是共用的 mxpage.html，外加一段
# 把 MX_PROVOKE 接到 Rust 命令上的胶水。产物 target/release/aom-mx-tauri，已被 .gitignore 排除。
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
cp ../mxpage.html dist/index.html
cat >> dist/index.html <<'GLUE'
<script>
  // 自激活挑衅在 Tauri 里由 Rust 侧执行（set_focus / 建新窗口）。
  let mxSeq = 0;
  window.MX_PROVOKE = () => {
    const inv = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (!inv) { window.focus(); return; }
    inv("mx_provoke");
    if (Date.now() - (window.__mxLastPop || 0) > 3000) {
      window.__mxLastPop = Date.now();
      inv("mx_popup", { seq: ++mxSeq });
    }
  };
GLUE
echo '</script>' >> dist/index.html
cargo build --release
# 打成 .app：栈识别读的是 bundle 结构和 Info.plist（裸二进制会被判成 native，实测），
# LSUIElement 让它从诞生起就是 accessory。
OUT="dist/aom-mx-tauri.app"
rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS" "$OUT/Contents/Resources"
cp target/release/aom-mx-tauri "$OUT/Contents/MacOS/"
cat > "$OUT/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>aom-mx-tauri</string>
  <key>CFBundleIdentifier</key><string>org.liangai.aom-mx-tauri</string>
  <key>CFBundleName</key><string>aom-mx-tauri</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
codesign --force --sign - "$OUT" 2>/dev/null || true
echo "built $PWD/$OUT"
