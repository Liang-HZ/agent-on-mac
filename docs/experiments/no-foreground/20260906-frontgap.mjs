// 「护栏问错了人」的直接读数：NSWorkspace 的缓存 vs WindowServer 的答案。
//
// 要回答的问题：`aom-hidkey --expect-front` 在一个**不转 run loop** 的短命进程里读
// `NSWorkspace.shared.frontmostApplication`。这个属性由激活通知更新，而通知要 run loop
// 才收得到。那么它读到的到底是此刻的前台，还是进程启动那一刻的快照？
//
// 做法：起两个自己的 fixture（A / B），交替 activate 它们，每次切换后立刻连续跑
// `aom-hidkey front`（一行同时打印两个口径）。前台刚翻过的那几十毫秒里，两个口径
// 不一致的比例就是护栏那道缝的宽度。
//
// 用法：N=200 node docs/experiments/no-foreground/20260906-frontgap.mjs
import { execSync, execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { existsSync, statSync } from "node:fs";

const ROOT = "/Users/simplelife/OpenSource/agent-on-mac";
const SRC = join(ROOT, "test/fixture/FixtureApp.swift");
const HID = join(ROOT, "bin/aom-hidkey");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const N = Number(process.env.N || 200);

function build(name) {
  const bin = join(ROOT, "bin", name);
  if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(SRC).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${bin}" "${SRC}"`, { stdio: "inherit" });
  }
  return bin;
}
const A = build("aom-frontgap-a"), B = build("aom-frontgap-b");
const env = { ...process.env, AOM_FIXTURE_REGULAR: "1" };
const pa = spawn(A, [], { stdio: "ignore", env });
const pb = spawn(B, [], { stdio: "ignore", env });
await sleep(1800);

const read = () => execFileSync(HID, ["front"], { encoding: "utf8" }).trim();
const parse = (s) => {
  const m = /ws=(-?\d+) (\S+) ns=(-?\d+) (\S+)/.exec(s);
  return m ? { wsPid: +m[1], ws: m[2], nsPid: +m[3], ns: m[4] } : null;
};

let agree = 0, disagree = 0;
const samples = [];
for (let i = 0; i < N; i++) {
  const target = i % 2 === 0 ? "aom-frontgap-a" : "aom-frontgap-b";
  const want = i % 2 === 0 ? pa.pid : pb.pid;
  try { execSync(`osascript -e 'tell application id "com.apple.systemevents" to set frontmost of first application process whose unix id is ${want} to true'`, { stdio: "ignore" }); }
  catch { /* 拿不到就跳过这一轮 */ }
  // 切换之后立刻连读三次：0ms / ~60ms / ~150ms
  for (const wait of [0, 60, 150]) {
    if (wait) await sleep(wait);
    const r = parse(read());
    if (!r) continue;
    const same = r.wsPid === r.nsPid;
    same ? agree++ : disagree++;
    if (!same && samples.length < 12) samples.push(`i=${i} wait=${wait}ms want=${target}(${want}) ws=${r.wsPid} ${r.ws} ns=${r.nsPid} ${r.ns}`);
  }
}
pa.kill(); pb.kill();
console.log(`\n=== ${N} 次切换 × 3 次读：一致 ${agree} · 不一致 ${disagree}`);
samples.forEach((s) => console.log("  " + s));
