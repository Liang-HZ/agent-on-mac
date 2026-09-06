#!/bin/zsh
# 2026-09-05 macOS 14.5：mediar-ai/MacosUseSDK 实测
# 问题：它能不能替 agent-on-mac 的 helper？读树多大、后台读会不会抢前台、输入是不是全局的。
# 前置：git clone https://github.com/mediar-ai/MacosUseSDK ~/aom-prior-art/MacosUseSDK && swift build -c release
set -u
HERE=${0:a:h}
B=~/aom-prior-art/MacosUseSDK/.build/release

pkill -x TextEdit 2>/dev/null; sleep 1
open -g -a TextEdit; sleep 5                 # 后台拉起并等稳定
PID=$(pgrep -x TextEdit | head -1); echo "TextEdit pid=$PID"

echo "--- 前台采样 10s；第 2 秒 TraversalTool 全量读，第 5 秒 --visible-only"
$HERE/front 10 & SAMP=$!
sleep 2
/usr/bin/time -p $B/TraversalTool "$PID" > /tmp/aom-mus-all.json 2>/tmp/aom-mus-all.err
sleep 3
$B/TraversalTool --visible-only "$PID" > /tmp/aom-mus-vis.json 2>/dev/null
wait $SAMP

echo "--- 输出体量"
echo "all      : $(wc -c </tmp/aom-mus-all.json) bytes, $(python3 -c 'import json,sys;print(len(json.load(open("/tmp/aom-mus-all.json"))["elements"]))' 2>/dev/null) elements"
echo "visible  : $(wc -c </tmp/aom-mus-vis.json) bytes, $(python3 -c 'import json,sys;print(len(json.load(open("/tmp/aom-mus-vis.json"))["elements"]))' 2>/dev/null) elements"
echo "--- 一条样本节点"
python3 -c 'import json;d=json.load(open("/tmp/aom-mus-vis.json"));print(json.dumps(d["elements"][:3],ensure_ascii=False,indent=1))' 2>/dev/null
echo "--- 顶层键（返回形状）"
python3 -c 'import json;d=json.load(open("/tmp/aom-mus-all.json"));print(list(d.keys()));print({k:v for k,v in d.items() if k!="elements"})' 2>/dev/null
echo "--- 耗时"; cat /tmp/aom-mus-all.err | tail -4

pkill -x TextEdit; rm -f /tmp/aom-mus-*.json /tmp/aom-mus-all.err
