#!/bin/bash
# Compile the AX helper. Output: bin/axd
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p bin
swiftc -O -swift-version 5 \
  -framework AppKit -framework ApplicationServices \
  -o bin/axd helper/main.swift
echo "built bin/axd ($(du -h bin/axd | cut -f1))"
