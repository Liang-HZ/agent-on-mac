#!/bin/sh
# Builds the helper binary. Requires Xcode Command Line Tools (swiftc).
set -e
cd "$(dirname "$0")/.."
mkdir -p bin
# 构建时间戳：写进二进制的 __TEXT,__aom_stamp 段，`desktop_app {op:"status"}` 读它回报
# builtAt。真机试用里注册出去的运行时（~/.agent-on-mac/runtime）悄悄落后仓库一天，
# 而没有任何东西能让 agent 察觉自己在跑旧版——时间戳跟着二进制走（install 是整文件
# 拷贝，实测拷贝后仍读得到），比比对源码文件可靠。
date -u +%Y-%m-%dT%H:%M:%SZ | tr -d '\n' > bin/.buildstamp
swiftc -O -swift-version 5 \
  -framework AppKit -framework ApplicationServices \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __aom_stamp -Xlinker bin/.buildstamp \
  -o bin/axd helper/main.swift $(ls helper/*.swift | grep -v "/main.swift$")
echo "built bin/axd ($(du -h bin/axd | cut -f1), stamp $(cat bin/.buildstamp))"
