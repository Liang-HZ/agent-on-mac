// 跑测试 —— 按平台分发到**各自独立**的套件。
//
// 两套测试不共用，因为它们证明的不是同一件事。mac 那套（scripts/test.sh）驱动真实
// TextEdit/Calculator、用 Swift 编译的 fixture 扮演「用户的硬件」、按 Accessibility
// 的语义断言；Windows 这套（test/win-*.mjs）驱动记事本、用 WindowFromPoint 验证遮罩
// 真的挡住了点击、按 UI Automation 的语义断言。硬凑成一份的结果只会是两边都残缺：
// 共用的部分要么退化成「调用没报错」这种证明不了什么的断言，要么在另一个平台上
// 必红——而一个总是红的测试等于没有测试。
//
// scripts/test.sh 一个字不改：它记的是在 mac 真机上踩出来的顺序和前台占用规则。

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);

const run = (file, args) =>
  spawnSync(file, args, { stdio: "inherit", cwd: ROOT, windowsHide: true });

// Windows 侧的套件清单。加新套件就往这里加一行，别在别处再列一遍。
// bg=true 表示「全程不占用前台」，也就是你正在用电脑时可以跑的那些。
const WIN_SUITES = [
  // 安装器套件是**纯逻辑**：它自建临时 HOME，自己把 platform 传进 buildAgents，
  // 不碰 helper、不碰真实界面，所以两个平台跑的是同一套断言，两边都该跑。
  // 而它管的正是 Windows 上最容易坏的那几件事（.cmd 的 chcp 与 CRLF、GUI 条目
  // 形状、路径按分隔符比而不是按 JSON 文本比），只在 mac 上跑等于不跑。
  // bg=true：全程不占前台。
  { file: "test/installer.mjs", name: "安装器：注册 / 卸载 / 启动器正文（纯逻辑）", bg: true },
  { file: "test/win-smoke.mjs", name: "协议 / 观察 / 输入 / 闸门 / 托管", bg: false },
  { file: "test/win-protocol.mjs", name: "观察层语义：selector / diff / until / 预算", bg: false },
  // 受控对照那一组：**必须**跑，它是唯一能证明「拦截真的发生过」的套件
  // （只看「锁上时没反应」的话，一次打偏的按键也能让测试通过）。需要自带 fixture。
  { file: "test/win-custody.mjs", name: "托管受控对照（需 fixture）", bg: false },
];

let r;
if (process.platform === "darwin") {
  // 旗标原样转发：--bg 是「只跑不抢前台的那批」，别在这里私自解释它的含义
  r = run("bash", [path.join(ROOT, "scripts", "test.sh"), ...argv]);
} else if (process.platform === "win32") {
  const helper = path.join(ROOT, "bin", "axd.exe");
  if (!fs.existsSync(helper)) {
    console.error(`helper 还没编译：${helper}\n先跑 node scripts/build.mjs`);
    process.exit(1);
  }
  const bgOnly = argv.includes("--bg");
  const suites = bgOnly ? WIN_SUITES.filter((s) => s.bg) : WIN_SUITES;
  if (bgOnly && suites.length < WIN_SUITES.length) {
    // 筛掉了什么必须说出来。默默少跑几个套件然后打印「通过」，比不跑更危险
    const dropped = WIN_SUITES.filter((s) => !s.bg).map((s) => s.file);
    console.log(`\x1b[33m--bg：跳过会占用前台的套件 ${dropped.join(" ")}\x1b[0m`);
  }
  if (!suites.length) {
    console.log("--bg 下没有可跑的套件：WIN_SUITES 里没有一条标了 bg=true。");
    process.exit(0);
  }
  let failed = 0;
  for (const s of suites) {
    console.log(`\n\x1b[1m${s.file}\x1b[0m — ${s.name}`);
    const one = run(process.execPath, [path.join(ROOT, s.file)]);
    if (one.error) { console.error(`起不来：${one.error.message}`); failed++; }
    else if (one.status !== 0) failed++;
  }
  console.log(failed ? `\n\x1b[31m${failed} 个套件失败\x1b[0m` : "\n\x1b[32m全部套件通过\x1b[0m");
  process.exit(failed ? 1 : 0);
} else {
  console.error(`不支持的平台：${process.platform}（本项目只在 macOS 与 Windows 上有 helper 实现）`);
  process.exit(1);
}

if (r.error) {
  console.error(`测试脚本起不来：${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
