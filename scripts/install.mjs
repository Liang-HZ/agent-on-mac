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
// helper 二进制（macOS 的 bin/axd、Windows 的 bin\axd.exe）由本机的编译器现编
// （swiftc / .NET Framework 自带的 csc）。不预编分发是有意的：用户能看着源码被编译成
// 他将要授权 / 将要让它驱动整个桌面的那个东西。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAgents } from "./agents.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOME = os.homedir();
const IS_WIN = process.platform === "win32";
// 状态目录两个平台都用 ~/.agent-on-mac（Windows 上就是 %USERPROFILE%\.agent-on-mac）。
// 不改成 %LOCALAPPDATA% 是因为 mcp/ 里的模块已经把它写死成这个默认值了
// （session-id.mjs 的 AGENT_ON_MAC_STATE_DIR 兜底、trace.mjs 的 traces 目录），
// 安装器另挑一个地方只会让「配置在哪」这个问题有两个答案。
const DATA_DIR = path.join(HOME, ".agent-on-mac");
const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
// 启动器在 Windows 上必须是 .cmd：cmd.exe 只按扩展名认可执行文件，没有 shebang 这回事
const MCP_LAUNCHER = path.join(DATA_DIR, IS_WIN ? "mcp-launcher.cmd" : "mcp-launcher.sh");
const SERVER_PATH = path.join(RUNTIME_DIR, "mcp", "server.mjs");
// 和 mcp/server.mjs 里的 helper 解析保持一致：win32 找 axd.exe，其余找 axd
const HELPER_NAME = IS_WIN ? "axd.exe" : "axd";
const HELPER_PATH = path.join(RUNTIME_DIR, "bin", HELPER_NAME);
// helper 源码与构建脚本分平台。同步进运行时的是**这次真正编译的那份**——
// 把另一个平台的源码也拷过去，用户在运行时目录里核对来源时反而会对着一个没被编译的文件。
const HELPER_SRC = IS_WIN ? "helper/main.cs" : "helper/main.swift";
const BUILD_SCRIPT = IS_WIN ? "scripts/build.ps1" : "scripts/build.sh";

// 同步到运行时的东西。helper 源码也带上——用户能在运行时目录里核对编译产物的来源。
// mcp/ 整目录同步而不是列文件清单：server.mjs import 了同目录的 agent-identity /
// session-id / trace（trace 又 import secret-shape），清单漏一个，注册出去的每个
// 客户端拉起的就是一个起不来的 server（症状只有一句 Connection closed）。整目录
// 跟着仓库走，将来往 mcp/ 加模块不用记得改这里。
const RUNTIME_FILES = [
  "mcp",
  HELPER_SRC,
  BUILD_SCRIPT,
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

/**
 * cmd.exe 的引号。批处理里 `set "VAR=值"` 和带引号的可执行文件路径都靠它兜住空格
 * （本仓库的路径里就有空格，家目录带空格的 Windows 用户更是常态）。
 * 引号自身在 cmd 里没有反斜杠转义这回事——只能翻倍，和 CSV 一个路子。
 * 注意 `%` 在批处理里仍会展开，路径里带 % 的极端情况这里兜不住（也没有干净的兜法）。
 */
function cmdq(s) {
  return `"${String(s).replace(/"/g, `""`)}"`;
}

/**
 * 把子进程的输出解成人能读的字符串。
 *
 * Windows 上 csc / powershell 的报错走的是**控制台代码页**（简中 936、繁中 950、
 * 日文 932…），不是 UTF-8。直接按 UTF-8 解，「不包含适合于入口点的静态 Main 方法」
 * 这半句就变成一串问号——错误码和文件路径还认得出，但真正说明白哪里错了的那半句没了。
 * 英文环境的输出是纯 ASCII，UTF-8 解出来本来就对，压根走不到下面那次 chcp。
 */
function decodeConsole(buf) {
  if (!buf || !buf.length) return "";
  const utf8 = Buffer.from(buf).toString("utf8");
  // U+FFFD 是「这串不是 UTF-8」的唯一可靠信号；没有它就别多此一举
  if (!IS_WIN || !utf8.includes("�")) return utf8;
  // 认不出的代码页（英文机器的 437/850 之类，反正也都是 ASCII）退回 UTF-8 的结果：
  // 宁可少美化一次，也不许因为一句报错的排版把安装器自己搞崩。
  const LABELS = { 936: "gbk", 950: "big5", 932: "shift_jis", 949: "euc-kr", 1252: "windows-1252" };
  try {
    const cp = Number(/(\d+)/.exec(String(spawnSync("chcp.com", { encoding: "utf8" }).stdout || ""))?.[1]);
    return LABELS[cp] ? new TextDecoder(LABELS[cp]).decode(buf) : utf8;
  } catch {
    return utf8;
  }
}

// ------------------------------------------------------------------ helper 编译

/** Windows 自带的 C# 编译器（.NET Framework 4.x，Win10/11 预装）。找不到就是真没有 */
function findCsc() {
  const win = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  // 先 64 位再 32 位：两个都能编出可用的 anycpu 产物，但 64 位那个是这台机器的常态；
  // 顺序和 scripts/build.ps1 里的一致，免得「探测说有、构建说没有」
  for (const arch of ["Framework64", "Framework"]) {
    const p = path.join(win, "Microsoft.NET", arch, "v4.0.30319", "csc.exe");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function toolchainAvailable() {
  if (IS_WIN) return !!findCsc();
  const r = spawnSync("xcrun", ["--find", "swiftc"], { stdio: "pipe" });
  return r.status === 0;
}

function buildHelper() {
  if (!toolchainAvailable()) {
    bad(
      IS_WIN
        ? "找不到 csc.exe（.NET Framework 4.x 的 C# 编译器）。\n" +
            "      Windows 10/11 本该预装它；如果这台机器上确实没有，去「启用或关闭 Windows 功能」\n" +
            "      里勾上 .NET Framework 4.x 即可。不需要装 Visual Studio，也不需要 SDK。"
        : "找不到 swiftc。装一次 Xcode 命令行工具即可（会弹系统对话框）：\n" +
            "      xcode-select --install"
    );
    return false;
  }
  try {
    // 和 scripts/build.mjs 里同一句 powershell 调用（-NoProfile / Bypass / -File 的理由见那边）。
    // 这里不 import build.mjs：那个文件是个会 process.exit 的脚本，不是模块。
    if (IS_WIN) {
      execFileSync(
        "powershell",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "build.ps1")],
        { stdio: "pipe", cwd: ROOT, windowsHide: true }
      );
    } else {
      execFileSync("/bin/sh", [path.join(ROOT, "scripts", "build.sh")], {
        stdio: "pipe",
        cwd: ROOT,
      });
    }
  } catch (e) {
    // csc 的报错走 **stdout**，powershell 的 throw 才走 stderr——只看 stderr 的话，
    // Windows 上编译失败得到的是一句「csc failed」，真正指出哪一行错的那句被丢掉了。
    // stdout 排前面：那才是人要看的编译器输出。
    const detail =
      [decodeConsole(e.stdout), decodeConsole(e.stderr)].map((s) => s.trim()).filter(Boolean).join("\n") ||
      e.message;
    bad(`helper 编译失败：\n${detail.slice(0, 800)}`);
    return false;
  }
  const built = path.join(ROOT, "bin", HELPER_NAME);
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
  // Windows 没有 Unix 权限位：fs.chmodSync 在那儿只有「只读」这一位有意义，
  // 传 0o755 会把文件设成可写（对的），传 0o644 也一样——但它表达的语义是假的，
  // 而且真正决定「能不能 exec」的是扩展名（.exe/.cmd）。干脆别调。
  if (!IS_WIN) fs.chmodSync(tmp, mode);
  // rename 到已存在的目标在 Windows 上也是原子的（ReplaceFile 语义），
  // 但目标正被执行时会 EPERM/EBUSY——这正是我们要的：宁可报错，也不要写出个半截 helper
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
  // helper 是唯一会被 exec 的运行时文件，也是唯一必须带可执行位的（Windows 上靠 .exe 扩展名）
  replaceAtomically(path.join(ROOT, "bin", HELPER_NAME), HELPER_PATH, 0o755);
}

/**
 * GUI 版 agent 客户端（Claude Desktop 这类）没有终端的 PATH——nvm / homebrew 装的
 * node 它一个都找不到，配置里写 "command": "node" 会直接 Connection closed。
 * 把当前这个 node 的绝对路径固化进 wrapper，跟调用方的环境无关。
 */
function writeLauncher() {
  // Windows 版是批处理，理由和 sh 版一模一样（GUI 客户端没有终端环境），
  // 只是每一处语法都得换：
  //   @echo off      —— 不然每条命令都会被回显到 stdout，而 stdout 就是 MCP 的
  //                     传输通道，一行回显就是一条解析不了的「JSON」，握手当场失败。
  //   set "X=Y"      —— 带引号的赋值形式：值里的空格和 &|<> 都不会被 cmd 二次解释，
  //                     且引号不会进到变量值里（写成 set X="Y" 才会）。
  //   exec 没有对应物 —— 批处理没法把自己替换掉，node 会是 cmd.exe 的子进程。
  //                     客户端杀 cmd.exe 时 node 可能活下来，所以 server 那边自己
  //                     盯着 stdin 关闭退出（mcp/server.mjs 一直如此），不靠信号。
  //   %*             —— 原样转发参数（MCP 客户端目前不传，但 sh 版转发了，保持一致）。
  //
  // **正文必须是纯 ASCII**，中文注释只留在这个源文件里。cmd.exe 是按当前 OEM 代码页
  // （中文机器上是 936/GBK）逐字节解码批处理的，而我们写出去的是 UTF-8：汉字的字节
  // 会被当成 GBK 双字节对错位配对，错位会跨行累积。真机实测（2026-09-02，本机 CP936）：
  // 只有一行中文 rem 时没事，**两行**中文 rem 连着写，cmd 就会把第二行 rem 的后半截
  // 当成一条命令去执行，stderr 上多出一句「'没有终端 PATH，node' 不是内部或外部命令」。
  // 这次只是脏了 stderr（stdout 上的 JSON-RPC 仍然干净，握手照常），但同样的错位
  // 只要凑出一个 & | > 字节，就是在用户机器上执行/重定向一条我们没写过的命令。
  // 换成 ASCII 后同一组测试 stderr 全空。
  const body = IS_WIN
    ? `@echo off\r\n` +
      `rem Generated by the agent-on-mac installer. Do not edit (reinstall overwrites).\r\n` +
      `rem ASCII only on purpose: cmd.exe decodes .cmd with the OEM codepage, and UTF-8\r\n` +
      `rem comments desync its parser (see writeLauncher in scripts/install.mjs).\r\n` +
      `rem GUI clients have no terminal PATH, so node's absolute path is baked in here.\r\n` +
      `set "AGENT_ON_MAC_HELPER=${HELPER_PATH}"\r\n` +
      `${cmdq(process.execPath)} ${cmdq(SERVER_PATH)} %*\r\n`
    : `#!/bin/sh
# 由 agent-on-mac 安装器生成，请勿手改（重装会覆盖）。
# GUI 应用拉起 MCP server 时没有终端 PATH，node 的绝对路径必须固化在这里。
export AGENT_ON_MAC_HELPER=${shq(HELPER_PATH)}
exec ${shq(process.execPath)} ${shq(SERVER_PATH)} "$@"
`;
  fs.mkdirSync(path.dirname(MCP_LAUNCHER), { recursive: true });
  fs.writeFileSync(MCP_LAUNCHER, body);
  // .cmd 的「可执行」是扩展名给的，chmod 在 Windows 上只会误伤只读位
  if (!IS_WIN) fs.chmodSync(MCP_LAUNCHER, 0o755);
}

// ------------------------------------------------------------------ 冒烟自检

/**
 * 文件齐全**不等于**起得来。真的把 MCP server 拉起来握一次手、再让它驱动 helper
 * 报一次权限状态——这是唯一能证明"装好了"的检查。
 */
function smokeTest() {
  // Windows：不能直接 spawn 那个 .cmd。Node 20.12+/22+ 修 CVE-2024-27980 之后，
  // 把批处理当可执行文件 spawn 会直接抛 EINVAL——不是「跑失败」，是根本起不来。
  // 套一层 cmd.exe 是**客户端真实会走的那条路**（我们注册给 GUI 客户端的条目
  // 就是 {"command":"cmd","args":["/c", 启动器]}），所以自检验的正是那条路，
  // 而不是绕开启动器直接拉 node —— 后者永远绿，正好漏掉启动器本身写坏的情况。
  //   /d 跳过 AutoRun 注册表项（用户装过的 doskey/清屏之类会往 stdout 吐东西，
  //      而 stdout 正是 MCP 的传输通道）。
  //   **不要加 /s**：/s 的语义是「把 /c 后面的第一个和最后一个引号去掉，剩下的原样用」。
  //      Node 会给带空格的参数自动加引号，被 /s 一剥就散成两半——2026-09-02 实测，
  //      把启动器放进 "space dir with (parens)" 后 /d /s /c 直接报
  //      「'C:\…\space' 不是内部或外部命令」，而同一个文件用 /d /c 正常起来。
  //      家目录带空格（"C:\Users\Zhang Liang"）是常态，这条不是边角情况。
  const [file, args] = IS_WIN
    ? [process.env.ComSpec || "cmd.exe", ["/d", "/c", MCP_LAUNCHER]]
    : [MCP_LAUNCHER, []];
  const r = spawnSync(file, args, {
    windowsHide: true,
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
        // 永远红。健康检查就是 desktop_app 的 status 档，返回字段和下面解析的正好对上：
        // macOS 是 axTrusted / screenCapture / version，Windows 是 platform /
        // helperVersion / os（那边没有要授权的东西，见 reportPermissions）。
        params: { name: "desktop_app", arguments: { op: "status" } },
      }) +
      "\n",
    encoding: "utf8",
    timeout: 20000,
  });
  // \r?\n：Windows 上这串要穿过 cmd.exe，行尾多一个 \r 就够让 JSON.parse 前的
  // 逐行切分错位（parse 本身容得下尾随空白，但 filter(Boolean) 容不下一个只有 \r 的「空行」）
  const lines = String(r.stdout || "").trim().split(/\r?\n/).filter((l) => l.trim());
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
  // 两边的 health 字段名不一样（mac: version / win: helperVersion）。取不到就打 ?，
  // 不要打出「axd vundefined」——那种输出会让人以为 helper 坏了，其实只是字段换了名字。
  ok(`helper 可用（${HELPER_NAME} v${data.version || data.helperVersion || "?"}）`);
  return data;
}

// ------------------------------------------------------------------ 权限

const AX_HOST_HINT =
  "授权要给「拉起 MCP server 的那个宿主应用」——终端里用 Claude Code 就给终端，\n" +
  "      用桌面版就给那个 App。宿主升级换了路径后授权会失效，需要重新勾一次。";

/**
 * Windows 这边没有「授权」这一节可报。
 *
 * UI Automation 不是受 TCC 那样的隐私门管的能力：任何普通用户进程都能读别的进程的
 * UI 树、都能发输入，不需要用户在系统设置里勾任何开关，也不会弹一次性授权框。
 * 所以这里不能沿用 macOS 那段——空报一句「辅助功能：未授权」会让人去找一个
 * 根本不存在的开关，然后得出「装坏了」的结论。
 *
 * 真正会拦住人的是另外两件事，都不是授权：
 *   · UIPI（完整性级别）：非管理员进程驱动不了以管理员身份运行的窗口，
 *     消息被内核静默丢弃，症状是「点了没反应」而不是报错。
 *   · 安全桌面（UAC 提权框、Ctrl+Alt+Del、登录屏）：它是另一个桌面，
 *     任何用户态自动化都读不到、点不着。
 * 这两条说清楚，比报一个不存在的权限有用。
 */
function reportWindowsHealth(health) {
  ok("权限：Windows 的 UI Automation 不需要任何系统授权（没有对应 macOS 辅助功能的开关）");
  if (health.os) skip(`系统：${health.os}`);
  skip(
    "两个天然够不着的地方（不是权限问题，给了也没用）：\n" +
      "      · 以管理员身份运行的窗口 —— 非管理员进程发不进去（UIPI），要驱动它得让宿主也提权\n" +
      "      · UAC 提权框 / 登录屏 —— 那是安全桌面，任何用户态自动化都碰不到"
  );
  // 截图在 Windows 上同样不需要授权，但 helper 眼下只实现了 health，
  // 说「可用」就是假话——如实说它还没到。
  skip("desktop_screenshot：Windows helper 尚未实现（目前只有 health）");
}

function reportPermissions(health) {
  if (!health) return;
  if (IS_WIN) return reportWindowsHealth(health);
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
  // 支持的平台各有各的 helper 实现：macOS 走 Accessibility API + CGEvent，
  // Windows 走 UI Automation。别的平台不是「还没测」，是压根没有可编译的 helper。
  if (process.platform !== "darwin" && process.platform !== "win32") {
    console.error(
      `agent-on-mac 不支持 ${process.platform}：它驱动的是各系统的原生无障碍接口` +
        "（macOS 的 Accessibility API / CGEvent，Windows 的 UI Automation），Linux 上没有对应实现。\n" +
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
      // Windows 上没有「下一步去授权」这一步（UIA 不需要授权），别给一句办不到的指引
      if (!IS_WIN && health && !health.axTrusted) {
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
    // 可执行位是 Unix 的概念。Windows 上「能不能跑」由扩展名决定（.exe / .cmd），
    // 而 fs.statSync().mode 那几位是 libuv 演出来的，拿它判断只会得到假红/假绿。
    const execBitOk = (p) => IS_WIN || !!(fs.statSync(p).mode & 0o111);
    if (!fs.existsSync(HELPER_PATH)) bad(`${HELPER_PATH} 不存在，跑一次 npx agent-on-mac install`);
    else if (!execBitOk(HELPER_PATH)) bad("helper 没有可执行位");
    else ok(`helper：${HELPER_PATH}`);
    if (!fs.existsSync(MCP_LAUNCHER)) bad("启动器不存在，跑一次 npx agent-on-mac install");
    else if (!execBitOk(MCP_LAUNCHER)) bad("启动器没有可执行位");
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
      // 比的是**本平台**那份源码：Windows 上运行时里只有 main.cs，拿 main.swift 去比
      // 会因为两边都不存在而静默跳过，看着「一致」其实一个字都没比
      [HELPER_SRC, HELPER_SRC, "helper 源码"],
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

    // Windows 上没有任何系统授权是我们让用户开的，也就没有要提醒他撤销的东西——
    // 照抄 macOS 那句话会让人去系统设置里找一个不存在的条目
    console.log(
      "\n\x1b[32m卸载完成。\x1b[0m" +
        (IS_WIN
          ? "\n没有需要你另外撤销的系统授权（UI Automation 本来就不需要授权）。"
          : "\n系统设置 → 隐私与安全性 → 辅助功能 里的授权条目需要你自己撤销" +
            "（那是给宿主 App 的授权，不归本程序管）。")
    );
    return 0;
  }

  console.error(`不认识的模式：${mode}`);
  return 1;
}

// 直接 `node scripts/install.mjs` 跑时才自动执行；被 bin/ 入口 import 时不执行。
// 判等必须走 pathToFileURL：Windows 上 argv[1] 是 C:\...\install.mjs，而 import.meta.url
// 是 file:///C:/.../install.mjs（盘符前多一道斜杠、分隔符反向、空格还被转成 %20——
// 本仓库路径里就有空格）。手拼 `file://` + argv[1] 在 Windows 上永远不相等，
// 结果是 `node scripts/install.mjs --check` 静默地什么都不做、退出码 0。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.unknown.length) {
    console.error(`不认识的旗标：${flags.unknown.join(" ")}`);
    process.exit(1);
  }
  const mode = flags.uninstall ? "uninstall" : flags.check ? "check" : "install";
  process.exit(await run(mode, flags));
}
