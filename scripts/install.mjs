// Agent on Mac — 安装 / 检查 / 卸载
//
//   node scripts/install.mjs              安装（编译 helper、同步运行时、注册进各 agent）
//   node scripts/install.mjs --check      体检：每一项都真的验一遍，不是查文件在不在
//   node scripts/install.mjs --uninstall  卸载：只摘我们自己写进去的东西
//
//   --yes            不交互，全选（agent 代跑 / CI）
//   --agents=a,b     只处理这几个客户端；--no-agents 全跳过
//   --keep-data      卸载时连运行时一起保留（整个 ~/.agent-on-mac 原样不动）
//   --help           打印旗标说明就退出，什么都不做
//
// 卸载删的只有我们装进去的东西（runtime/、启动器、helper 自己的协调状态）。
// traces/、config.json、agents/、session-*.json 这些是用户用它产生的，逐项点名保留。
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
/**
 * Windows 启动器（.cmd）的正文。导出是为了让 test/installer.mjs 在任何平台上都能验它——
 * 这几条规矩全是 cmd.exe 的解析规矩，跟跑测试的机器是什么系统无关。
 *
 * 每一处语法都和 sh 版不同：
 *   @echo off      —— 不然每条命令都会被回显到 stdout，而 stdout 就是 MCP 的
 *                     传输通道，一行回显就是一条解析不了的「JSON」，握手当场失败。
 *                     必须是**第一行**：它之前的任何一行都会被回显出去。
 *   chcp 65001>nul —— 见下。
 *   set "X=Y"      —— 带引号的赋值形式：值里的空格和 &|<> 都不会被 cmd 二次解释，
 *                     且引号不会进到变量值里（写成 set X="Y" 才会）。
 *   exec 没有对应物 —— 批处理没法把自己替换掉，node 会是 cmd.exe 的子进程。
 *                     客户端杀 cmd.exe 时 node 可能活下来，所以 server 那边自己
 *                     盯着 stdin 关闭退出（mcp/server.mjs 一直如此），不靠信号。
 *   %*             —— 原样转发参数（MCP 客户端目前不传，但 sh 版转发了，保持一致）。
 *
 * `chcp 65001 >nul` 是这里最不能删的一行。cmd 按系统 OEM 代码页（中文机是 GBK）
 * 逐字节解析批处理，而我们按 UTF-8 落盘；下面那两行路径来自 os.homedir()，
 * 中文用户名在中文 Windows 上极常见。只要路径里有一个中文字，GBK 就会把 UTF-8 的
 * 尾字节和后面的 `\`(0x5C) 拼成一个双字节字——**连路径分隔符都会被吃掉**，node 收到
 * 一串乱码路径后报 Cannot find module，而客户端那边只显示一句 Connection closed。
 * 所以它必须排在**任何含路径的行之前**：cmd 是逐行现读的，chcp 只对它后面的行生效，
 * 排在后面等于没加。`>nul` 也不能省——chcp 会往 stdout 打一句「活动代码页: 65001」，
 * 而 stdout 是 MCP 的传输通道，那一句就是一条解析不了的 JSON。
 *
 * **正文仍然保持纯 ASCII**，中文注释只留在这个源文件里。这样 chcp 之前的那几行
 * 用什么代码页读都一样，而 chcp 之后的行已经按 UTF-8 解了。真机实测（2026-09-02，
 * 本机 CP936）：两行中文 rem 连着写，cmd 会把第二行 rem 的后半截当成一条命令去执行，
 * stderr 上多出一句「'没有终端 PATH，node' 不是内部或外部命令」——这次只是脏了
 * stderr，但同样的错位只要凑出一个 & | > 字节，就是在用户机器上执行一条我们没写过的命令。
 *
 * 行尾一律 CRLF：cmd.exe 对纯 LF 的 .cmd 行为没有任何文档保证（旧版会把整个文件
 * 当成一行），而这个文件是安装器生成的，没有理由去押那个。
 */
export function winLauncherBody(helperPath, nodePath, serverPath) {
  return (
    `@echo off\r\n` +
    `chcp 65001 >nul\r\n` +
    `rem Generated by the agent-on-mac installer. Do not edit (reinstall overwrites).\r\n` +
    `rem ASCII only on purpose: cmd.exe decodes .cmd with the OEM codepage, and\r\n` +
    `rem chcp 65001 above must precede every line that carries a path.\r\n` +
    `rem GUI clients have no terminal PATH, so node's absolute path is baked in here.\r\n` +
    `set "AGENT_ON_MAC_HELPER=${helperPath}"\r\n` +
    `${cmdq(nodePath)} ${cmdq(serverPath)} %*\r\n`
  );
}

function writeLauncher() {
  const body = IS_WIN
    ? winLauncherBody(HELPER_PATH, process.execPath, SERVER_PATH)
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
      "\n" +
      // 工具表也要一起要。握手成功只证明「server 起来了」，不证明「客户端会看到工具」——
      // server 若在建工具表那一步出岔（模块少一个、schema 拼错），initialize 照样返回，
      // tools/list 返回 0 个工具，而客户端里那一栏就是空的。见 assertToolTable。
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) +
      "\n",
    encoding: "utf8",
    timeout: 20000,
  });
  // \r?\n：Windows 上这串要穿过 cmd.exe，行尾多一个 \r 就够让 JSON.parse 前的
  // 逐行切分错位（parse 本身容得下尾随空白，但 filter(Boolean) 容不下一个只有 \r 的「空行」）
  const lines = String(r.stdout || "").trim().split(/\r?\n/).filter((l) => l.trim());
  let init, health, tools;
  for (const l of lines) {
    try {
      const m = JSON.parse(l);
      if (m.id === 1) init = m;
      if (m.id === 2) health = m;
      if (m.id === 3) tools = m;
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
  assertToolTable(tools);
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

/**
 * 工具表非空才算装好。
 *
 * 「握上手」和「有工具可用」是两件事：server 在建工具表那一步出岔时 initialize 仍然
 * 正常返回，tools/list 回一个空数组，而用户在客户端里看到的是**一栏空的工具列表**，
 * 自检却全绿。空表必须是红的。
 *
 * 「查不了」和「查出来是 0」也是两件事，必须分开报：tools/list 那一条回包丢了、
 * 或者回的是 error（server 不支持、超时截断），我们并不知道工具表是什么样——
 * 那时报「0 个工具」是在编造一个我们没测到的结论。如实说 unavailable，让人自己去看。
 */
function assertToolTable(msg) {
  if (!msg) return warn("工具表：查不了（tools/list 没有回包，可能被超时截断）——这一项没结论");
  if (msg.error) return warn(`工具表：查不了（tools/list 返回错误 ${msg.error.code}：${msg.error.message}）——这一项没结论`);
  const list = msg.result?.tools;
  if (!Array.isArray(list)) return warn("工具表：查不了（tools/list 的回包里没有 tools 数组）——这一项没结论");
  if (!list.length)
    return bad(
      "工具表是空的：server 起得来，但一个工具都没登记出来 —— 客户端里那一栏会是空的。\n" +
        "      多半是 mcp/ 里的工具注册出了岔子，重装或看 server 的 stderr"
    );
  ok(`工具表：${list.length} 个工具（${list.slice(0, 4).map((t) => t.name).join("、")}…）`);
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

/**
 * 卸载没收干净的东西，最后统一交代（见 run() 的收尾）。
 * 「没报错」和「真的清干净了」是两回事，用户有权知道剩了什么、为什么。
 */
const LEFTOVERS = [];

/**
 * 一步失败不许阻断其余步骤。
 *
 * 卸载以前是一条直线：任何一步抛异常，后面的步骤全都轮不到执行，卸载以一段堆栈收场——
 * 而用户以为卸干净了。运行时目录里有正被 exec 的 helper（替换时会 EPERM/EBUSY，见
 * replaceAtomically 的注释），agent 配置也可能被别的进程占着，这些都是真实会抛的地方。
 * run() 和 bin/agent-on-mac.mjs 都没有 try/catch，所以兜底只能在这里。
 */
function step(what, fn) {
  try {
    return fn();
  } catch (e) {
    stepFailed(what, e);
    return undefined;
  }
}

/** step 的 async 版：同步的 try/catch 兜不住一个 rejected promise（runAgents 是 async 的） */
async function stepAsync(what, fn) {
  try {
    return await fn();
  } catch (e) {
    stepFailed(what, e);
    return undefined;
  }
}

function stepFailed(what, e) {
  const why = String(e?.code || e?.message || e).slice(0, 160);
  bad(`${what} 失败：${why}（其余步骤照常继续）`);
  LEFTOVERS.push({ what, why });
}

/**
 * 逐个删，一个删不掉不影响别的。
 *
 * fs.rmSync(recursive) 是遇到第一个删不掉的就整棵放弃：helper 正被某个还没退出的
 * 客户端执行着的时候，runtime/mcp/ 下那些**该删也删得掉的** .mjs 就跟着一起留下了。
 * 这里改成自己走一遍，把能删的都删掉，剩下的如实报出来。
 * maxRetries 交给 Node：句柄释放有延迟，重试几次就好了。
 */
export function removeTree(target) {
  const failed = [];
  const walk = (p) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      return; // 本来就没有
    }
    if (st.isDirectory() && !st.isSymbolicLink()) {
      let entries = [];
      try {
        entries = fs.readdirSync(p);
      } catch (e) {
        failed.push([p, e.code || e.message]);
        return;
      }
      for (const e of entries) walk(path.join(p, e));
    }
    try {
      fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (e) {
      failed.push([p, e.code || e.message]);
    }
  };
  walk(target);
  return failed;
}

/** 删一棵树并如实汇报：删干净了报 ✓，没删干净报 ✗ 并记进 LEFTOVERS */
function removeAndReport(label, target, hint = "") {
  if (!fs.existsSync(target)) return skip(`${label}：本来就没有`);
  const failed = removeTree(target);
  if (!failed.length) return ok(`${label}：已移除 ${target}`);
  const [first, code] = failed[0];
  bad(
    `${label}：没能全部移除（${failed.length} 项没删掉，第一个：${first} — ${code}）` +
      (hint ? `\n      ${hint}` : "")
  );
  LEFTOVERS.push({ what: label, why: `${failed.length} 项残留于 ${target}`, hint });
}

/**
 * ~/.agent-on-mac 里哪些是**我们装进去的**、哪些是**用它产生的**。
 *
 * 装进去的只有这几样：运行时目录、启动器，以及 helper 自己为协调而写的两处状态
 * （front-gate/ 是跨 helper 的闸门协调点，last-inject.json 是最后一次注入的记录）——
 * helper 一删，这两样就是没人读的死文件。
 *
 * 除此之外目录里的一切都是**用户用这个工具产生的东西**：traces/ 是他留下的执行轨迹、
 * config.json 是他改过的配置、agents/ 是按客户端攒下的状态、session-*.json 是各次
 * 会话的记录。卸载是「把我装的东西拿走」，不是「把你产生的东西也一并烧掉」——
 * 一句 rmSync 整棵删掉，用户拿不回来，而且事先没人问过他。
 * 要一并清就自己 rm -rf，那是他的决定，不是卸载器替他做的决定。
 */
const OUR_DATA = ["runtime", "mcp-launcher.sh", "mcp-launcher.cmd", "front-gate", "last-inject.json"];

export function classifyData(dataDir) {
  let entries;
  try {
    entries = fs.readdirSync(dataDir);
  } catch {
    return { ours: [], theirs: [] };
  }
  return {
    ours: entries.filter((e) => OUR_DATA.includes(e)),
    theirs: entries.filter((e) => !OUR_DATA.includes(e)),
  };
}

export function removeData(keepData, dataDir = DATA_DIR) {
  if (keepData) {
    skip(`按 --keep-data 保留 ${dataDir}`);
    return;
  }
  if (!fs.existsSync(dataDir)) {
    skip(`${dataDir} 不存在`);
    return;
  }
  const { ours, theirs } = classifyData(dataDir);
  for (const name of ours) removeAndReport(`运行时 ${name}`, path.join(dataDir, name));
  if (!theirs.length) {
    // 我们的东西是这个目录里的全部内容，那这个目录也该走
    removeAndReport("状态目录", dataDir);
    return;
  }
  // 点名，不是「还有一些文件」——用户要能照着这份名单决定留哪个删哪个
  const named = theirs.slice(0, 8).join("、") + (theirs.length > 8 ? ` 等 ${theirs.length} 项` : "");
  skip(
    `保留 ${dataDir}：里面这些是你用这个工具产生的东西，不代你删——\n` +
      `      ${named}\n` +
      `      确定不要了就自己删：rm -rf ${dataDir}`
  );
}

// ------------------------------------------------------------------ 收尾

/**
 * 装完要交代「注册了哪几家、怎么单独摘掉」。
 *
 * agent 代跑时是**默认全装**的（非 TTY 不弹清单），用户没有在那一刻做过任何选择——
 * 所以这句话是他事后知情和反悔的唯一入口。它不是锦上添花的日志，是那个默认的正当性来源。
 * 之前 runAgents 的返回值被整个丢掉了，装完那一屏只有一句「装好了」，
 * 用户既不知道自己的哪几个客户端被改了，也不知道怎么单独摘掉其中一家。
 */
function printRegistered(res) {
  if (!res) return;
  const { installed = [], skipped = [], failed = [] } = res;
  if (!installed.length) return;
  console.log(`
\x1b[1m已注册进这 ${installed.length} 个客户端：\x1b[0m ${installed.join("、")}${
    skipped.length ? `\n（跳过：${skipped.join("、")}）` : ""
  }${failed.length ? `\n（没装上：${failed.join("、")}——往上翻看 ✗ 那几行）` : ""}
  不想要其中某一家：\x1b[36mnpx agent-on-mac uninstall --agents=${installed[0]}\x1b[0m
  全部摘掉：        \x1b[36mnpx agent-on-mac uninstall\x1b[0m
  只会删掉配置里 "agent-on-mac" 这一个键，改前自动备份，文件其余内容不动。`);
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

    printRegistered(res);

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
    LEFTOVERS.length = 0;

    // 每一段各自兜底。摘配置那一步抛了，也照样往下走删运行时——反过来更要紧：
    // 以前任何一步抛异常，后面的步骤全都轮不到跑，用户看到的是一段堆栈加一个
    // 「卸载失败」的印象，而盘上真实剩下什么谁也说不清。
    head("从 agent 客户端摘除");
    await stepAsync("从 agent 客户端摘除", () => runAgents("uninstall", agentOpts));

    head("运行时");
    step("删除运行时", () => removeData(flags.keepData));

    // 有没清干净的就如实说，别用一句「卸载完成」盖过去——用户得知道盘上还剩什么、
    // 为什么剩、以及怎么收尾。
    if (LEFTOVERS.length) {
      console.log(`\n\x1b[33m卸载没能全部完成\x1b[0m，这 ${LEFTOVERS.length} 项没收干净：`);
      for (const l of LEFTOVERS) console.log(`  · ${l.what}：${l.why}${l.hint ? `\n    ${l.hint}` : ""}`);
      console.log("  其余步骤都已经跑完了。把上面挡路的东西（多半是还开着的 agent 客户端）关掉，再跑一次卸载即可。");
    }

    // Windows 上没有任何系统授权是我们让用户开的，也就没有要提醒他撤销的东西——
    // 照抄 macOS 那句话会让人去系统设置里找一个不存在的条目
    console.log(
      `\n\x1b[32m卸载${LEFTOVERS.length ? "（部分）" : ""}完成。\x1b[0m` +
        (IS_WIN
          ? "\n没有需要你另外撤销的系统授权（UI Automation 本来就不需要授权）。"
          : "\n系统设置 → 隐私与安全性 → 辅助功能 里的授权条目需要你自己撤销" +
            "（那是给宿主 App 的授权，不归本程序管）。")
    );
    return LEFTOVERS.length ? 1 : 0;
  }

  console.error(`不认识的模式：${mode}`);
  return 1;
}

/**
 * `--help` 的正文。--agents 那一段是一张**手写的 id 表**：加一家客户端忘了改这里，
 * 用户就没法单独装/摘那一家（他不可能猜到 id 长什么样）。test/installer.mjs 拿
 * buildAgents 的真实 id 逐个来对，漏一个就红。
 */
export const FLAGS_USAGE = `用法：node scripts/install.mjs [--check | --uninstall] [旗标]

不带模式旗标就是安装：编译 helper、把运行时同步到 ~/.agent-on-mac、注册进本机装着的
agent 客户端（改前自动备份，只写 "agent-on-mac" 这一个键，文件其余内容不动）。

模式：
  --check          自检：逐项验一遍装好没有（含真的把 server 拉起来跑一次），不改任何东西
  --uninstall      卸载：摘掉各客户端里我们那个键，删掉运行时与启动器；
                   你用它产生的东西（traces/、config.json、agents/、session-*.json）
                   一概保留并逐项点名，不代你删

旗标：
  --yes / -y       跳过逐个确认，全部注册（agent 代跑 / CI 用这个）
  --agents=a,b     只处理这几个客户端。当前可用的 id：
                   claude-code、claude-desktop、workbuddy、zcode、opencode、kimi、
                   gemini、antigravity、qoder-cli、qoder-cli-cn、qoder-ide-cn、
                   trae-cn、qoder-ide、trae、deepseek-harness、codex
  --no-agents      跳过 agent 注册，只装运行时
  --keep-data      卸载时连运行时一起保留（整个 ~/.agent-on-mac 原样不动）
  --help / -h      显示本帮助，不做任何事`;

// 直接 `node scripts/install.mjs` 跑时才自动执行；被 bin/ 入口 import 时不执行。
// 判等必须走 pathToFileURL：Windows 上 argv[1] 是 C:\...\install.mjs，而 import.meta.url
// 是 file:///C:/.../install.mjs（盘符前多一道斜杠、分隔符反向、空格还被转成 %20——
// 本仓库路径里就有空格）。手拼 `file://` + argv[1] 在 Windows 上永远不相等，
// 结果是 `node scripts/install.mjs --check` 静默地什么都不做、退出码 0。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flags = parseFlags(process.argv.slice(2));
  // help 必须排在最前面，且必须**直接退出**。
  //
  // 这里以前解析了 flags.help 却从不使用：`node scripts/install.mjs --help` 于是落进
  // 默认模式，跑完一次**完整安装**——编译 helper、覆盖 ~/.agent-on-mac/runtime、
  // 改写本机每一个 agent 客户端的配置。问帮助的人不该收获这些。
  // （bin/agent-on-mac.mjs 那个入口一直是对的，只有直接跑脚本这条路漏了。）
  if (flags.help) {
    console.log(FLAGS_USAGE);
    process.exit(0);
  }
  if (flags.unknown.length) {
    console.error(`不认识的旗标：${flags.unknown.join(" ")}\n\n${FLAGS_USAGE}`);
    process.exit(2);
  }
  const mode = flags.uninstall ? "uninstall" : flags.check ? "check" : "install";
  process.exit(await run(mode, flags));
}
