#!/bin/bash
# 编 aom-mx-appkit（AppKit 栈的矩阵 fixture）。产物在 bin/，已被 .gitignore 排除。
set -euo pipefail
cd "$(dirname "$0")/../../.."
swiftc -O -swift-version 5 -framework AppKit -o bin/aom-mx-appkit test/fixture/appkit/MXAppKit.swift
