// Agent on Mac — 安装 / 检查 / 卸载
//
//   node scripts/install.mjs              安装（编译 helper、同步运行时、注册进各 agent）
//   node scripts/install.mjs --check      体检：每一项都真的验一遍，不是查文件在不在
//   node scripts/install.mjs --uninstall  卸载：只摘我们自己写进去的东西
//
//   --yes            不交互，全选（agent 代跑 / CI）
//   --agents=a,b     只处理这几个客户端；--no-agents 全跳过
//   --keep-data      卸载时保留 ~/.agent-on-mac
//
// 为什么要把代码同步到 ~/.agent-on-mac 而不是就地注册仓库路径：
//   1. **TCC**：macOS 对 ~/Documents、~/Desktop、~/Downloads 有访问控制。仓库
//      恰好克隆在那儿的话，agent 客户端（尤其 GUI 的）去 exec 里面的脚本会被系统
//      静默挡掉，症状只有一句 Connection closed。运行时放在 ~ 下的普通目录里没这问题。
//      （这条是 agent-in-chrome 真踩出来的，不是预防性设计。）
//   2. 仓库被删/移动/切分支时，已注册的客户端不会跟着炸。
//
// helper 二进制（bin/axd）由本机 swiftc 现编。不预编分发是有意的：
// 用户能看着源码被编译成他授权辅助功能的那个东西。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runAgents } from "./agents.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOME = os.homedir();
const DATA_DIR = path.join(HOME, ".agent-on-mac");
const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
const MCP_LAUNCHER = path.join(DATA_DIR, "mcp-launcher.sh");
const SERVER_PATH = path.join(RUNTIME_DIR, "mcp", "server.mjs");
const HELPER_PATH = path.join(RUNTIME_DIR, "bin", "axd");

// 同步到运行时的东西。helper 源码也带上——用户能在运行时目录里核对编译产物的来源。
// mcp/ 整目录同步而不是列文件清单：server.mjs import 了同目录的 agent-identity /
// session-id / trace（trace 又 import secret-shape），清单漏一个，注册出去的每个
// 客户端拉起的就是一个起不来的 server（症状只有一句 Connection closed）。整目录
// 跟着仓库走，将来往 mcp/ 加模块不用记得改这里。
const RUNTIME_FILES = [
  "mcp",
  "helper/main.swift",
  "scripts/build.sh",
  "README.md",
  "LICENSE",
];

/**
 * 旗标解析。拼错的旗标必须报错而不是被忽略——`--agent=kimi`（少个 s）静默变成
 * 「注册全部客户端」是最糟的那种意外。
 */
export function parseFlags(argv) {
  const flags = {
    yes: false,
    check: false,
    uninstall: false,
    noAgents: false,
    keepData: false,
    help: false,
    agents: null,
    unknown: [],
  };
  for (const a of argv) {
    if (a === "--yes" || a === "-y") flags.yes = true;
    else if (a === "--check") flags.check = true;
    else if (a === "--uninstall") flags.uninstall = true;
    else if (a === "--no-agents") flags.noAgents = true;
    else if (a === "--keep-data") flags.keepData = true;
    else if (a === "--help" || a === "-h") flags.help = true;
    else if (a.startsWith("--agents="))
      flags.agents = a.slice(9).split(",").map((s) => s.trim()).filter(Boolean);
    else flags.unknown.push(a);
  }
  return flags;
}

const ok = (s) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const skip = (s) => console.log(`  \x1b[90m·\x1b[0m ${s}`);
const warn = (s) => console.log(`  \x1b[33m!\x1b[0m ${s}`);
const bad = (s) => {
  console.log(`  \x1b[31m✗\x1b[0m ${s}`);
  problems++;
};
let problems = 0;
const head = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// ------------------------------------------------------------------ helper 编译

function swiftcAvailable() {
  const r = spawnSync("xcrun", ["--find", "swiftc"], { stdio: "pipe" });
  return r.status === 0;
}

function buildHelper() {
  if (!swiftcAvailable()) {
    bad(
      "找不到 swiftc。装一次 Xcode 命令行工具即可（会弹系统对话框）：\n" +
        "      xcode-select --install"
    );
    return false;
  }
  try {
    execFileSync("/bin/sh", [path.join(ROOT, "scripts", "build.sh")], {
      stdio: "pipe",
      cwd: ROOT,
    });
  } catch (e) {
    bad(`helper 编译失败：\n${String(e.stderr || e.message).slice(0, 800)}`);
    return false;
  }
  const built = path.join(ROOT, "bin", "axd");
  if (!fs.existsSync(built)) {
    bad("helper 编译命令跑完了但产物不存在");
    return false;
  }
  ok(`helper 已编译：${built}（${(fs.statSync(built).size / 1024).toFixed(0)} KB）`);
  return true;
}

// ------------------------------------------------------------------ 运行时同步

/**
 * 原子替换：拷到同目录的临时名，再 rename 盖上去。三件事都靠它——
 *   不存在「文件缺失」的窗口（正在并发拉起的进程不会 ENOENT）；
 *   正在运行的旧进程继续用旧 inode，内核层面互不干扰；
 *   也从不「原地截断重写」一个可能正被读取或执行的文件。
 * 真机踩过反例（2026-09-01）：先 rm 再 cp 出来的新 helper 文件被内核毒化——
 * 此后每次 exec 它都楔死在不可中断等待里（kill -9 无效，重启才清得掉），
 * 所有客户端的工具调用一起挂，同字节的任何副本都正常。成因无法从用户态
 * 确证，但把替换做成不留窗口、不动原 inode 的原子操作，是能收掉这类
 * 窗口的最小改法。
 */
function replaceAtomically(from, to, mode) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.incoming-${process.pid}`;
  fs.copyFileSync(from, tmp);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, to);
}

function syncRuntime() {
  for (const rel of RUNTIME_FILES) {
    const from = path.join(ROOT, rel);
    if (!fs.existsSync(from)) continue;
    const to = path.join(RUNTIME_DIR, rel);
    // 镜像语义：仓库里删掉的文件不许在运行时里残留——否则 server 可能
    // import 到一个只存在于旧版本的模块，装了「更新」跑的还是拼不齐的旧目录。
    if (fs.statSync(from).isDirectory()) {
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true });
    } else {
      replaceAtomically(from, to, 0o644);
    }
  }
  // helper 是唯一会被 exec 的运行时文件，也是唯一必须带可执行位的
  replaceAtomically(path.join(ROOT, "bin", "axd"), HELPER_PATH, 0o755);
}

/**
 * GUI 版 agent 客户端（Claude Desktop 这类）没有终端的 PATH——nvm / homebrew 装的
 * node 它一个都找不到，配置里写 "command": "node" 会直接 Connection closed。
 * 把当前这个 node 的绝对路径固化进 wrapper，跟调用方的环境无关。
 */
function writeLauncher() {
  const body = `#!/bin/sh
# 由 agent-on-mac 安装器生成，请勿手改（重装会覆盖）。
# GUI 应用拉起 MCP server 时没有终端 PATH，node 的绝对路径必须固化在这里。
export AGENT_ON_MAC_HELPER=${shq(HELPER_PATH)}
exec ${shq(process.execPath)} ${shq(SERVER_PATH)} "$@"
`;
  fs.mkdirSync(path.dirname(MCP_LAUNCHER), { recursive: true });
  fs.writeFileSync(MCP_LAUNCHER, body);
  fs.chmodSync(MCP_LAUNCHER, 0o755);
}

// ------------------------------------------------------------------ 冒烟自检

/**
 * 文件齐全**不等于**起得来。真的把 MCP server 拉起来握一次手、再让它驱动 helper
 * 报一次权限状态——这是唯一能证明"装好了"的检查。
 */
function smokeTest() {
  const r = spawnSync(MCP_LAUNCHER, [], {
    input:
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }) +
      "\n" +
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        // 工具名必须是 server 真有的：`desktop_health` 这个名字不存在，等于自检
        // 永远红。健康检查就是 desktop_app 的 status 档（Accessibility / Screen
        // Recording / helper 版本），返回字段和下面解析的正好对上。
        params: { name: "desktop_app", arguments: { op: "status" } },
      }) +
      "\n",
    encoding: "utf8",
    timeout: 20000,
  });
  const lines = String(r.stdout || "").trim().split("\n").filter(Boolean);
  let init, health;
  for (const l of lines) {
    try {
      const m = JSON.parse(l);
      if (m.id === 1) init = m;
      if (m.id === 2) health = m;
    } catch {}
  }
  if (!init?.result?.serverInfo) {
    bad(
      `MCP server 起不来（launcher: ${MCP_LAUNCHER}）\n      stderr: ${String(
        r.stderr || ""
      ).slice(0, 300)}`
    );
    return null;
  }
  ok(`MCP server 握手正常（${init.result.serverInfo.name} v${init.result.serverInfo.version}）`);
    let data = null;
    try {
      data = JSON.parse(health.result.content.find((c) => c.type === "text").text);
    } catch {
      bad("desktop_app {op:\"status\"} 没有返回可解析的结果");
      return null;
    }
  ok(`helper 可用（axd v${data.version}）`);
  return data;
}

// ------------------------------------------------------------------ 权限

const AX_HOST_HINT =
  "授权要给「拉起 MCP server 的那个宿主应用」——终端里用 Claude Code 就给终端，\n" +
  "      用桌面版就给那个 App。宿主升级换了路径后授权会失效，需要重新勾一次。";

function reportPermissions(health) {
  if (!health) return;
  if (health.axTrusted) {
    ok("辅助功能：已授权");
  } else {
    warn(
      "辅助功能：未授权 —— 这是唯一必需的权限，没有它读不了界面也点不了按钮。\n" +
        "      系统设置 → 隐私与安全性 → 辅助功能 → 打开对应 App 的开关\n" +
        `      ${AX_HOST_HINT}`
    );
  }
  if (health.screenCapture) ok("屏幕录制：已授权（desktop_screenshot 可用）");
  else
    skip(
      "屏幕录制：未授权（可选）。只影响 desktop_screenshot；" +
        "读界面/点击/输入全都不需要它"
    );
}

// ------------------------------------------------------------------ 卸载

function removeData(keepData) {
  if (keepData) {
    skip(`按 --keep-data 保留 ${DATA_DIR}`);
    return;
  }
  if (!fs.existsSync(DATA_DIR)) {
    skip(`${DATA_DIR} 不存在`);
    return;
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  ok(`已删除 ${DATA_DIR}`);
}

// ------------------------------------------------------------------ 主流程

export async function run(mode, flags = {}) {
  problems = 0;
  if (process.platform !== "darwin") {
    console.error(
      "agent-on-mac 只支持 macOS：它驱动的是 macOS 的 Accessibility API 和 CGEvent。\n" +
        "网页任务在任何平台都可以用姊妹项目 agent-in-chrome。"
    );
    return 1;
  }

  const agentOpts = {
    serverPath: SERVER_PATH,
    mcpLauncher: MCP_LAUNCHER,
    yes: flags.yes,
    agents: flags.agents || null,
    noAgents: flags.noAgents,
  };

  if (mode === "install") {
    console.log("\x1b[1magent-on-mac 安装\x1b[0m");

    head("1/4 编译 helper");
    if (!buildHelper()) {
      console.log("\n\x1b[31m安装中止\x1b[0m：helper 是整套东西的地基，编译不过就没有下一步。");
      return 1;
    }

    head(`2/4 同步运行时到 ${DATA_DIR}`);
    syncRuntime();
    ok(`运行时：${RUNTIME_DIR}`);
    writeLauncher();
    ok(`启动器：${MCP_LAUNCHER}`);

    head("3/4 自检");
    const health = smokeTest();
    reportPermissions(health);

    head("4/4 注册进本机的 agent 客户端");
    const res = await runAgents("install", agentOpts);

    console.log("");
    if (problems) {
      console.log(`\x1b[33m装完了，但有 ${problems} 项没过\x1b[0m（往上翻看 ✗ 那几行）`);
    } else if (res.cancelled) {
      console.log("\x1b[33m运行时已就位，agent 注册被取消\x1b[0m。补注册：npx agent-on-mac install");
    } else {
      console.log("\x1b[32m装好了。\x1b[0m");
      if (health && !health.axTrusted) {
        console.log("下一步：去系统设置里给宿主 App 勾上「辅助功能」，然后重启该 App。");
      } else {
        console.log("重启 agent 客户端后，desktop_* 工具就会出现在它的工具列表里。");
      }
    }
    return problems ? 1 : 0;
  }

  if (mode === "check") {
    console.log("\x1b[1magent-on-mac 体检\x1b[0m");

    head("运行时");
    if (!fs.existsSync(SERVER_PATH)) bad(`${SERVER_PATH} 不存在，跑一次 npx agent-on-mac install`);
    else ok(`server：${SERVER_PATH}`);
    if (!fs.existsSync(HELPER_PATH)) bad(`${HELPER_PATH} 不存在，跑一次 npx agent-on-mac install`);
    else if (!(fs.statSync(HELPER_PATH).mode & 0o111)) bad("helper 没有可执行位");
    else ok(`helper：${HELPER_PATH}`);
    if (!fs.existsSync(MCP_LAUNCHER)) bad("启动器不存在，跑一次 npx agent-on-mac install");
    else if (!(fs.statSync(MCP_LAUNCHER).mode & 0o111)) bad("启动器没有可执行位");
    else ok(`启动器：${MCP_LAUNCHER}`);

    // 运行时里的代码比仓库旧 = 改了源码没重装，客户端跑的是旧版本。
    // 只有从仓库跑 check 时才比得了（npm 安装场景 ROOT 就是包本身，天然一致）。
    // mcp/ 是整目录同步的，比对也逐文件——只比 server.mjs 会漏掉「改了别的模块」
    // 的旧运行时，那种一样是客户端跑旧代码。
    const mcpSrcDir = path.join(ROOT, "mcp");
    const mcpFiles = fs.existsSync(mcpSrcDir)
      ? fs
          .readdirSync(mcpSrcDir)
          .filter((f) => f.endsWith(".mjs"))
          .map((f) => [`mcp/${f}`, `mcp/${f}`, f])
      : [];
    for (const [rel, runtimeRel, what] of [
      ...mcpFiles,
      ["helper/main.swift", "helper/main.swift", "helper 源码"],
    ]) {
      const src = path.join(ROOT, rel);
      const dst = path.join(RUNTIME_DIR, runtimeRel);
      if (!fs.existsSync(src) || !fs.existsSync(dst)) continue;
      if (fs.readFileSync(src, "utf8") !== fs.readFileSync(dst, "utf8")) {
        warn(`运行时里的${what}和仓库里的不一致 —— 客户端跑的是旧版本，重装以更新`);
      }
    }

    head("跑一次");
    const health = problems ? null : smokeTest();
    reportPermissions(health);

    head("agent 客户端注册情况");
    await runAgents("check", agentOpts);

    console.log("");
    console.log(problems ? `\x1b[31m${problems} 项没过\x1b[0m` : "\x1b[32m全部通过\x1b[0m");
    return problems ? 1 : 0;
  }

  if (mode === "uninstall") {
    console.log("\x1b[1magent-on-mac 卸载\x1b[0m");

    head("从 agent 客户端摘除");
    await runAgents("uninstall", agentOpts);

    head("运行时");
    removeData(flags.keepData);

    console.log(
      "\n\x1b[32m卸载完成。\x1b[0m\n" +
        "系统设置 → 隐私与安全性 → 辅助功能 里的授权条目需要你自己撤销" +
        "（那是给宿主 App 的授权，不归本程序管）。"
    );
    return 0;
  }

  console.error(`不认识的模式：${mode}`);
  return 1;
}

// 直接 `node scripts/install.mjs` 跑时才自动执行；被 bin/ 入口 import 时不执行
if (import.meta.url === `file://${process.argv[1]}`) {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.unknown.length) {
    console.error(`不认识的旗标：${flags.unknown.join(" ")}`);
    process.exit(1);
  }
  const mode = flags.uninstall ? "uninstall" : flags.check ? "check" : "install";
  process.exit(await run(mode, flags));
}
