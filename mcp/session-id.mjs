// 本 MCP 进程的会话身份（sid 的前缀 / 回落值）怎么来。
//
// 为什么单独一个文件：这段推导是纯函数 + 一个认领动作，值得被单测钉住——
// 它错一次的表现是「标签页突然不归我了」，那个症状在真机上极难归因。
//
// ---------------------------------------------------------------------------
// 事故本体
//
// 老实现是 `s${process.pid}-${Date.now()}`，假设「一个 MCP 进程 = 一次会话」。
// 这个假设在真实客户端下不成立：**Claude Code 按需拉起、闲置回收 MCP server**。
// 用户在同一轮对话里连续操作，中间稍有停顿 server 就被回收；下一次调用拉起新进程、
// 新 pid，于是 sid 变了——扩展照旧按 sid 判归属，上一秒还归你的标签页立刻变成
// 「另一个 agent 会话的」，报「别去抢」。
//
// 2026-08-04 实测：一次多步表单操作里 sid 连换三次（s80337 → s82677 → s83022），
// 每次都把已接管的标签页孤儿化，多步浏览器任务根本做不完。
//
// ---------------------------------------------------------------------------
// 现在的做法：绑父进程 + 认领
//
// MCP server 是被客户端（Claude Code / Cursor / …）当子进程拉起的，所以
// **父进程 = 客户端**，它在整轮对话里稳定，正是「一次会话」该有的粒度。
//
// 只用 ppid 不够，两个坑：
//
//   1. pid 会被系统回收复用。隔一阵子另一个进程拿到同一个 ppid，就会继承上一个
//      会话的标签页归属。所以再拼上**父进程的启动时刻**——(ppid, 启动时刻)
//      这一对在一台机器上不会重复。
//
//   2. 同一个父进程可以**同时**拉起多个 server（测试夹具就是这么干的，用户也可能
//      同时开两个用同一客户端的会话）。它们必须互相隔离，否则两个会话抢同一批
//      标签页——那正是这套 sid 机制存在的理由。所以拿身份要先「认领」：
//      认领文件被一个**活着的**实例占着，后来者就退回到进程级唯一的身份。
//
// 于是两种情形都对：**先后**重启拿回同一个身份（前任已死，认领成功）；
// **并发**运行各自独立（占用者还活着，后来者去下一个槽位）。
//
// ---------------------------------------------------------------------------
// 第二次事故：父进程不一定是客户端（2026-08-13）
//
// 上面那套「父进程 = 客户端」的假设，在**桌面客户端**下不成立：它不直接 spawn
// server，中间隔着一个**一次性的**启动器。真机 ps（Claude 桌面端）：
//
//   node …/server.mjs            ← 我们
//     ← /Applications/Claude.app/Contents/Helpers/disclaimer …/mcp-launcher.sh
//     ← /Applications/Claude.app/Contents/MacOS/Claude          ← 真正的客户端
//
// 中间那层每拉起一次 server 就新建一个，所以 (ppid, 启动时刻) **每次重启都不同**——
// 等于退回了老实现。实测 15 分钟里 sid 换了 7 次，每换一次就在浏览器里留下一个
// 认不回来的标签组（用户看到的是「遗留 / 休眠」越攒越多）。
//
// 判据不能靠时间差之类的猜测（客户端 CLI 也常常是「起来就拉 server」）。这里认的是
// **一个确定的事实**：那一层的命令行里写着**我们自己的**启动脚本或 server 路径——
// 一个除了拉起我们别无用途的进程，天然不配当会话身份。于是往上再走一级。
// 其它客户端（CLI 直接 spawn）的父进程命令行里没有我们的路径，一步都不会多走。
//
// ---------------------------------------------------------------------------
// 第三次事故：客户端本身重启，身份就断了（2026-08-13）
//
// 上面两条都只保「server 重启」。**客户端自己重启**（用户退出 Claude Code 再进来，
// 或者换一轮对话）时 anchorPid 和 lstart 一起变，于是 key 全新——扩展那头组账本上
// 记的 sid 永远对不上号，用户上一轮开的那组标签页再也认不回来，只能等它过期解散。
//
// 所以认领文件里额外记一份**身份指纹**（工作区 · 品牌兜底 · 形态，全是本机取证、
// 与 pid 无关的东西）。新进程起来时先扫一遍：占用者已经死了、指纹跟我一模一样、
// 文件又不算太老的，**继承它的 key 当自己的 sid**。等于「同一个客户端、同一个目录、
// 一天之内」被当成同一段工作。
//
// 三条边界，缺一条这机制就会去抢别人的组：
//   · 占用者还活着的一律不碰——那是并发的另一段会话，不是我的前世。
//   · 指纹要**完全**一致，null 也算一个值：证据不足时宁可另起一个 sid，不去猜。
//   · 老格式的认领文件（没有 id 字段）不继承：没有指纹就没有判据，同上。
//
// 已知代价：两个同身份的 server 同时重启时可能互换 key（各自认回对方的组）——
// 与槽位那处是同一个 tradeoff，两边的组都还有人认，不会变成谁也够不着的遗留组。
//
// ---------------------------------------------------------------------------
// 第四次事故：启动器判据被 `--mcp-config` 骗了（2026-08-13）
//
// 第二次事故那条判据是「命令行里点名了我们的路径 = 只为拉起我们而存在」。它有一个
// 没写出来的前提：**只有启动器才会把我们的路径写在命令行里**。Claude 桌面端的
// 「本地 agent 模式」打破了这个前提——它每轮对话拉起一个 Claude Code 引擎进程，
// 而引擎的 argv 里嵌着一整份 MCP 配置：
//
//   …/Application Support/Claude/claude-code/2.1.227/claude.app/…/claude
//     --mcp-config {"mcpServers":{"agent-in-chrome":{"command":"node",
//                                 "args":["/…/mcp/server.mjs"]}}}
//
// 我们的 server.mjs 路径就在里面，于是引擎被判成启动器、被跳过，锚点一路爬到
// Claude.app 主进程。那个进程是 **app 级**的（多轮对话共用），后果有两条：每轮对话
// 只能靠槽位后缀区分（`-2`、`-3`，先后顺序一变就串），以及 `~/.claude/sessions/<pid>.json`
// 永远读不到——那个文件按**引擎 pid** 命名，四段身份里的会话名整段丢失。
//
// 判据补一条，同样只认确定的事实：**命令行里含 `--mcp-config` 的进程是在给我们递配置，
// 那是客户端在做的事，不是启动器在做的事。** 顺序上它排在「点名了 self」之前、排在
// `mcp-launcher.sh` 之后——旧连接器那层 disclaimer 的 argv 里只有脚本路径、没有
// `--mcp-config`，不受影响；万一哪天两者同时出现，认脚本那条更硬。
//
// 修完之后桌面端本地 agent 模式的形状是：server 的父进程直接就是引擎（含 --mcp-config），
// 一跳都不走，锚点 = 引擎 pid，每轮对话一个，会话文件也对得上号。

import fsMod from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
// PORTED from agent-in-chrome (same author, Apache-2.0), unchanged except this
// line: that project keeps its state under a token module this one does not have.
// Everything below is the sibling's, including the incident notes — the failure
// modes it records (clients that report middleware names, sessions that must
// survive a client restart) are the same ones here.
import os from "node:os";
const defaultDataDir = () =>
  process.env.AGENT_ON_MAC_STATE_DIR || path.join(os.homedir(), ".agent-on-mac");

/** 认领记录多久算过期：父进程早没了的残留文件，超过这个期限顺手清掉 */
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // 存在但不属于我们，也算活着
  }
};

// ---------------------------------------------------------------------------
// Windows 上的进程表：没有 /bin/ps，只能问 WMI
//
// mac 那边是**按 pid 单查**（见 agent-identity.mjs 的 procSource：单查 1.6ms、
// 全表 60ms，逐级查快一个量级）。**Windows 上这个结论正好反过来**——本机实测
// （Win10 19045，约 300 个进程，2026-09-02）：
//
//   wmic 单个 pid          150 ms   ← 起一次 wmic 的固定开销就是这么大
//   wmic 全表              173 ms   ← 多问 300 个进程只多花 20ms
//   PowerShell CIM 单个    414 ms
//   PowerShell CIM 全表    424 ms
//
// spawn 的固定开销压倒一切，所以这里是**一次全表 + 进程内快照**：一条链走六跳
// 也只付一次 173ms，按 mac 那样逐级查要付六次（约 0.9 秒，全在握手路径上）。
// 快照给 5 秒 TTL——握手期间的所有查询共用同一次，之后再问会重新取，长期跑着的
// 进程不会读到一张化石表。
//
// wmic 是**已弃用组件**（Windows 11 较新版本已不预装），所以撞不到它就退到
// `Get-CimInstance Win32_Process`：慢一倍多，但只要有 PowerShell 就一定在。
// 两条都不通返回 null——和 mac 上「ps 不可用」同一个出口：不猜，不显示。
//
// 编码是这里唯一的坑：**wmic 按本机 ANSI 代码页输出**（本机 936，中文安装目录
// 按 UTF-8 解就是乱码），而这几个值恰恰要拿来认品牌、还要跟我们**自己的路径**
// 比对以判定启动器——路径一乱码，身份和会话归属一起错。加 `chcp 65001` 没用
// （实测 wmic 不认），`/output:` 写出来的文件倒是 UTF-16（实测），但路径里的
// 盘符冒号会被 wmic 当成非法全局开关。所以：全表先按 UTF-8 解，**只给真正要用的
// 那几个 pid** 补一次 CIM 单查（PowerShell 那头能强制 UTF-8 输出）。一条链最多
// 八跳，非 ASCII 又是少数，代价可控。
const WIN_SNAP_TTL_MS = 5000;
// U+FFFD。按码点写而不是写字面量：这个字符本身就是「编码坏掉」的产物，
// 源文件再被哪个工具转一次码它就悄悄变了，那样这条修复分支会永远不触发
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);
let winSnap = null; // { at, table: Map<pid,{ppid,command,start}>, ansi }
let wmicGone = false; // wmic 不在这台机器上：别每次都去撞一次 ENOENT

/** 只给测试用：把进程表快照清掉，让同一进程里能连着验多种情形 */
export function resetWinProcCache() {
  winSnap = null;
  wmicGone = false;
}

const PS_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
// 起子进程的两条共同规矩：
//   · **stderr 丢掉**。execFileSync 默认把子进程的 stderr 直接倒进**我们的** stderr，
//     而这两条命令失败时话很多（wmic 的「没有实例」、PowerShell 一整块红字堆栈）。
//     MCP 的 stdout 是协议通道（没碰，execFileSync 自己收着），stderr 是客户端会
//     显示的日志——一次识别失败刷十行报错不是「说清楚」，是噪音。
//   · **不弹控制台窗口**。桌面客户端拉起的 server 自己没有控制台，起 wmic /
//     PowerShell 这种控制台程序会在用户屏幕上闪一个黑框。Node 从 v12 起
//     windowsHide 默认就是 true，这里显式写出来：一是当文档，二是不赌默认值不变。
const QUIET = { stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
// 输出一律先钉死 UTF-8，否则 PowerShell 也跟着 ANSI 走，白换一条路
const PS_PRELUDE = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;";
// 一行一个进程，制表符分隔：pid \t ppid \t 启动时刻 \t 命令行。
// 命令行里的换行先压成空格——多行会把「一行一条」这个前提毁掉
const PS_ROW = "([string]$X.ProcessId+[char]9+[string]$X.ParentProcessId+[char]9+[string]$X.CreationDate.Ticks+[char]9+([string]$X.CommandLine -replace '[\\r\\n]',' ')+[char]10)";

/**
 * wmic 还会把值里的 `&` `<` `>` 转成 XML 实体（`/format:list` 用的就是一张 XSL）。
 * 实测（本机 2026-09-02）：`a&b<c>d"e'f` 出来是 `a&amp;b&lt;c&gt;d"e'f`——引号和
 * 撇号**不转**，所以只还原它确实转的这三个。**一遍扫过去**而不是逐个 replace：
 * 命令行里原本就有 `&amp;` 时 wmic 给的是 `&amp;amp;`，一遍扫正好还原成 `&amp;`，
 * 分两遍会把它继续吃成 `&`。
 *
 * 不还原会怎样：shell 拉起的客户端命令行里 `&&`、`2>` 满地都是（本机实测的
 * bash 父进程就是），带 `&` 的安装目录也存在——路径一变，认品牌和比对启动器
 * 两件事一起错。
 */
const unxml = (s) => s.replace(/&(amp|lt|gt);/g, (_, e) => (e === "amp" ? "&" : e === "lt" ? "<" : ">"));

/** wmic 的 `/format:list` 输出：空行分隔的记录，每行一个 `Key=value` */
function parseWmicList(text) {
  const out = new Map();
  let rec = {};
  let lastKey = null;
  const flush = () => {
    const pid = Number(rec.ProcessId);
    if (Number.isInteger(pid) && pid > 0) {
      out.set(pid, {
        ppid: Number(rec.ParentProcessId),
        command: unxml(String(rec.CommandLine || "").trim()),
        start: String(rec.CreationDate || "").trim(),
      });
    }
    rec = {};
    lastKey = null;
  };
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/\r/g, "");
    if (!line) {
      if (lastKey) flush();
      continue;
    }
    const m = /^([A-Za-z]+)=([\s\S]*)$/.exec(line);
    if (m) {
      rec[m[1]] = m[2];
      lastKey = m[1];
    } else if (lastKey) {
      rec[lastKey] += "\n" + line; // 值里带换行（命令行理论上可以）：接回上一个键
    }
  }
  if (lastKey) flush();
  return out;
}

/** 制表符四段一行的输出（CIM 那条路自己排的版） */
function parseTsvTable(text) {
  const out = new Map();
  for (const line of String(text).split("\n")) {
    const m = /^(\d+)\t(\d*)\t(\S*)\t([\s\S]*)$/.exec(line.replace(/\r$/, ""));
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    out.set(pid, { ppid: Number(m[2]), command: m[4].trim(), start: m[3] });
  }
  return out;
}

/** 全表，一次取回。返回 { table, ansi }；两条路都不通返回 null */
function winProcTableOnce(exec) {
  if (!wmicGone) {
    try {
      const out = exec("wmic", ["process", "get", "processid,parentprocessid,creationdate,commandline", "/format:list"], {
        encoding: "utf8",
        timeout: 8000,
        ...QUIET,
        maxBuffer: 16 << 20, // 本机 300 个进程约 130KB；留足余量，超了宁可走 CIM
      });
      const table = parseWmicList(out);
      if (table.size) return { table, ansi: true };
    } catch (e) {
      // 命令根本不在（Win11 已弃用）才记住；超时/权限之类的偶发失败不该永久改路
      if (e?.code === "ENOENT") wmicGone = true;
    }
  }
  try {
    const out = exec(
      "powershell.exe",
      [...PS_ARGS, `${PS_PRELUDE}Get-CimInstance Win32_Process|ForEach-Object{$X=$_;[Console]::Out.Write(${PS_ROW})}`],
      { encoding: "utf8", timeout: 20000, ...QUIET, maxBuffer: 16 << 20 }
    );
    const table = parseTsvTable(out);
    if (table.size) return { table, ansi: false };
  } catch {}
  return null;
}

/** 单查一个 pid，走 CIM（UTF-8 正确）。只用来修 wmic 那份乱码了的命令行 */
function winCimOne(pid, exec) {
  try {
    const out = exec(
      "powershell.exe",
      [...PS_ARGS, `${PS_PRELUDE}$X=Get-CimInstance Win32_Process -Filter ('ProcessId=' + ${Number(pid)});if($X){[Console]::Out.Write(${PS_ROW})}`],
      { encoding: "utf8", timeout: 10000, ...QUIET }
    );
    return parseTsvTable(out).get(Number(pid)) || null;
  } catch {
    return null;
  }
}

/**
 * win32 上某个进程的 `{ ppid, command, start }`；查不到返回 null。
 *
 * `start` 是 WMI 的 CreationDate（wmic 给 CIM_DATETIME 串 `20260902003114.276259+480`，
 * CIM 那条给 .NET Ticks）——两种都只当**不透明常量**用，见 parentStartToken。
 * agent-identity 那边整条父进程链也走这个函数，两处共用同一份快照。
 */
export function winProcInfo(pid, exec = execFileSync) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const now = Date.now();
  if (!winSnap || now - winSnap.at >= WIN_SNAP_TTL_MS) {
    const got = winProcTableOnce(exec);
    winSnap = { at: now, table: got?.table || new Map(), ansi: !!got?.ansi };
  }
  const rec = winSnap.table.get(pid);
  if (!rec) return null;
  // ANSI 解码把非 ASCII 路径打成了 U+FFFD：只有这几个真要用的 pid 值得再花一次
  // CIM 单查（约 0.4 秒）把命令行换成正确的。修过就写回快照，不重复付这个钱
  if (winSnap.ansi && rec.command.includes(REPLACEMENT_CHAR)) {
    const fixed = winCimOne(pid, exec);
    const merged = { ...rec, command: fixed?.command || rec.command };
    winSnap.table.set(pid, merged);
    return merged;
  }
  return rec;
}

/**
 * 读父进程的启动时刻，返回可用于拼 id 的短字符串；读不到返回 null。
 *
 * 用 ps 的 lstart（绝对时间）而不是 etime（相对时长）：etime 每秒都在变，
 * 拿它拼 id 等于每次重启都换一个新 id，白改。
 *
 * Windows 上没有 lstart，取 WMI 的 CreationDate。它**只当不透明常量用**：这里对
 * 它的全部要求是「同一个父进程恒定、pid 被回收复用后不同」，从不还原成时间，
 * 所以不解析格式（微秒分辨率，撞不上）。Date.parse 认不出这两种格式，于是它天然
 * 走下面那条哈希出口——和 mac 上 locale 异常时是同一条路，不是新加的分支。
 */
export function parentStartToken(ppid, exec = execFileSync) {
  if (!Number.isInteger(ppid) || ppid <= 1) return null;
  try {
    const out =
      process.platform === "win32"
        ? winProcInfo(ppid, exec)?.start || ""
        : exec("/bin/ps", ["-o", "lstart=", "-p", String(ppid)], {
            encoding: "utf8",
            timeout: 2000,
          });
    const s = String(out || "").trim();
    if (!s) return null;
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t.toString(36);
    // Date.parse 认不出来（locale 异常）也别放弃：原样哈希成一个短串。
    // 它只需要「同一个父进程恒定、不同父进程不同」，不需要能还原成时间
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  } catch {
    return null;
  }
}

/** 一个客户端最多分出几个并发槽位；超了退回进程级唯一身份 */
const MAX_SLOTS = 8;

/**
 * 继承一个旧 key 最多回溯多久。超过这个期限的组早就被扩展解散了（那边的窗口是
 * 15 分钟），继承回来只是拿到一个空壳 sid，白让两段无关的工作共用一个身份。
 */
const INHERIT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 身份指纹：认领文件里用来判断「这是不是同一个客户端、同一段工作」的那几个字段。
 *
 * 只取**与 pid 无关**的本机取证结果——它们在同一个客户端、同一个目录下重启前后
 * 必须逐字相同，否则继承就成了瞎认。会话标题不进指纹：它是对话开始后才生成的，
 * 启动这一刻取不到，进了指纹反而每次都对不上。
 */
export function fingerprintOf(local) {
  if (!local || typeof local !== "object") return null;
  return { w: local.workspace ?? null, b: local.brandFallback ?? null, s: local.surface ?? null };
}

/** 指纹相等。null 也是一个值：一边有工作区一边没有，就是两段不同的工作 */
function sameFingerprint(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (a.w ?? null) === (b.w ?? null) && (a.b ?? null) === (b.b ?? null) && (a.s ?? null) === (b.s ?? null);
}

/**
 * 造一个「继承旧 key」的函数。**继承成功返回那个 key**（没得继承返回 false）。
 *
 * 只在自己的 key 还没有认领文件时才找——那正是「客户端换了一茬」的形状。key 已经
 * 在了说明同一个客户端还在原地（只是 server 被回收重启），走原来的认领路就对了，
 * 这时候去翻别的槽位只会把两个都是自己的槽位调换过来。
 */
export function makeInheritor({
  dir = defaultDataDir(),
  fs = fsMod,
  isAlive = pidAlive,
  now = Date.now,
  maxAgeMs = INHERIT_MAX_AGE_MS,
} = {}) {
  return function inherit(key, fingerprint, pid) {
    if (!key || !fingerprint) return false;
    if (fs.existsSync(path.join(dir, `session-${key}.json`))) return false;
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.startsWith("session-") && n.endsWith(".json"));
    } catch {
      return false;
    }
    let best = null;
    for (const n of names) {
      let d = null;
      try {
        d = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      } catch {
        continue; // 坏文件：不猜
      }
      if (!d || typeof d !== "object") continue;
      if (!d.id) continue; // 老格式没有指纹 = 证据不足
      if (isAlive(d.pid)) continue; // 还有人占着：那是并发的另一段会话
      const at = Number(d.at || 0);
      if (!(now() - at < maxAgeMs)) continue;
      if (!sameFingerprint(d.id, fingerprint)) continue;
      if (!best || at > best.at) best = { at, name: n };
    }
    if (!best) return false;
    const got = best.name.slice("session-".length, -".json".length);
    try {
      fs.writeFileSync(path.join(dir, best.name), JSON.stringify({ pid, at: now(), id: fingerprint }), { mode: 0o600 });
    } catch {
      return false; // 写不进去就没接管成功，别声称继承到了
    }
    return got;
  };
}

/**
 * 造一个「认领某个会话身份」的函数。**认领成功返回真正拿到的 key**（失败返回 false）。
 *
 * 用独占创建（flag "wx"）抢，抢不到再看占用者死没死——顺序反过来的话，
 * 两个同时启动的实例会双双读到「没人占」，然后一起写，一起以为自己拿到了。
 *
 * **槽位**：同一个客户端可以同时开好几轮对话，每轮一个 server。第一个拿 `key`，
 * 后来的依次拿 `key-2`、`key-3`……返回的就是实际拿到的那个。以前这里只有一个槽，
 * 抢不到的一律退回「自己的 pid」——而那个身份**每次重启都会变**，于是第二轮往后的
 * 对话每被回收一次就丢一次标签组。槽位让它们各自也稳定下来。
 *
 * 代价是**两个 server 同时重启**时可能互换槽位（各自认回对方的组）。这是拿一个
 * 罕见的错配换掉一个必然发生的丢失：两边的组都还有人认，不会变成谁也够不着的遗留组。
 */
export function makeClaimer({ dir = defaultDataDir(), fs = fsMod, isAlive = pidAlive, maxSlots = MAX_SLOTS } = {}) {
  return function claim(key, pid, fingerprint = null) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {}
    for (let slot = 1; slot <= maxSlots; slot++) {
      const slotKey = slot === 1 ? key : `${key}-${slot}`;
      const file = path.join(dir, `session-${slotKey}.json`);
      // id 是身份指纹，供下一茬客户端继承这个 key 用（见文件头第三次事故）；
      // 取不到身份时就不写，读的那头据此判定「证据不足，不继承」
      const payload = JSON.stringify(fingerprint ? { pid, at: Date.now(), id: fingerprint } : { pid, at: Date.now() });
      try {
        fs.writeFileSync(file, payload, { flag: "wx", mode: 0o600 });
        return slotKey;
      } catch (e) {
        if (e?.code !== "EEXIST") return false; // 目录不可写等：别硬拿，退回唯一身份
      }
      let cur = null;
      try {
        cur = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {}
      // 占用者还活着（且不是自己）→ 这个槽轮不到我们，看下一个
      if (cur && cur.pid !== pid && isAlive(cur.pid)) continue;
      try {
        fs.writeFileSync(file, payload, { mode: 0o600 });
        return slotKey;
      } catch {
        return false;
      }
    }
    return false;
  };
}

/** 顺手清掉父进程早已不在、且久未更新的认领文件，别让这个目录只涨不减 */
export function pruneClaims({ dir = defaultDataDir(), fs = fsMod, isAlive = pidAlive, now = Date.now } = {}) {
  let removed = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith("session-") && n.endsWith(".json"));
  } catch {
    return 0;
  }
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      if (isAlive(d?.pid)) continue;
      if (now() - Number(d?.at || 0) < STALE_MS) continue;
      fs.unlinkSync(f);
      removed++;
    } catch {
      // 读不动/坏文件：不去猜，留着，它下次会被独占创建那一步自然处理掉
    }
  }
  return removed;
}

/** 读某个进程的命令行（含参数）；读不到返回空串 */
export function processInfo(pid, exec = execFileSync) {
  if (!Number.isInteger(pid) || pid <= 1) return { ppid: null, command: "" };
  // Windows 走同一份进程表快照（见上）：这里和 clientPid 的每一跳都不再单独 spawn
  if (process.platform === "win32") {
    const p = winProcInfo(pid, exec);
    return p && Number.isInteger(p.ppid) ? { ppid: p.ppid, command: p.command } : { ppid: null, command: p?.command || "" };
  }
  try {
    const out = exec("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const s = String(out || "").trim();
    const m = /^(\d+)\s+([\s\S]*)$/.exec(s);
    if (!m) return { ppid: null, command: "" };
    return { ppid: Number(m[1]), command: m[2] };
  } catch {
    return { ppid: null, command: "" };
  }
}

/**
 * 这个进程是不是「只为拉起我们而存在」的一次性启动器？
 *
 * 判据是它的命令行里点名了**我们自己的**文件——启动脚本，或这次跑的这份 server。
 * 不用时间差、不用进程名白名单：那些都是猜，而猜错的代价是把身份绑到一个错的进程上。
 *
 * 例外：命令行里含 `--mcp-config` 的，是**把配置递给我们的客户端**（我们的路径出现在
 * 它 argv 里的那份 JSON 里），不是启动器。见文件头第四次事故。
 *
 * Windows 上同一个启动器换了两身皮：`.sh` 在这儿没人执行，装出去的是
 * `mcp-launcher.cmd`（cmd 拉起）和 `mcp-launcher.ps1`（PowerShell 拉起）。
 * 名字漏认一个，那一层就不会被跳过——身份锚在一个「每拉起一次就新建一个」的
 * 进程上，正是第二次事故的形状。
 *
 * 还有一处只在 Windows 上成立：**路径不分大小写**。同一份 server.mjs，客户端配置里
 * 写成 `C:\Users\…` 还是 `c:\users\…` 都能跑，父进程 argv 里就照原样出现；按字面比
 * 就会漏判。所以 win32 上两边一起折成小写再比——折的是大小写，不是分隔符：把 `/`
 * 和 `\` 也当同一个字符会让判据变松，而这条判据宁可漏判也不该误判（误判 = 跳过一个
 * 真正的客户端，把身份绑到它的父进程上）。
 */
export function isLauncherFor(command, self) {
  if (!command) return false;
  if (command.includes("mcp-launcher.sh")) return true;
  if (process.platform === "win32" && /mcp-launcher\.(cmd|ps1)\b/i.test(command)) return true;
  if (command.includes("--mcp-config")) return false;
  if (!self) return false;
  if (process.platform === "win32") return command.toLowerCase().includes(String(self).toLowerCase());
  return command.includes(self);
}

/**
 * 沿父进程链往上找**真正的客户端**：跳过一次性启动器那几层（见文件头第二次事故）。
 * 返回 { pid, hops }；一步都不用走时 hops 为 0。
 */
export function clientPid({ ppid = process.ppid, self = process.argv[1], info = processInfo, maxHops = 3 } = {}) {
  let cur = ppid;
  for (let hops = 0; hops < maxHops; hops++) {
    const { ppid: up, command } = info(cur);
    if (!isLauncherFor(command, self)) return { pid: cur, hops };
    if (!Number.isInteger(up) || up <= 1) return { pid: cur, hops }; // 再往上就是 launchd，到此为止
    cur = up;
  }
  return { pid: cur, hops: maxHops };
}

/**
 * 推导本进程的 SESSION_ID。
 *
 * 优先级：显式环境变量 > 继承同身份的旧 key > 认领到的客户端身份 > 回落到进程级
 * 唯一（老行为）。最后那一档在两种情况下走：拿不到客户端进程信息（ps 不可用），
 * 或所有槽位都被活着的实例占着。两种都不比改动前更差。
 *
 * `identity` 是 agent-identity.mjs 的 probeLocal() 结果，只用来算指纹。不传就退回
 * 改动前的行为：不继承，也不往认领文件里写指纹。
 */
export function deriveSessionId({
  env = process.env,
  ppid = process.ppid,
  pid = process.pid,
  now = Date.now,
  startToken = parentStartToken,
  claim = null,
  anchor = null,
  identity = null,
  inherit = null,
} = {}) {
  const explicit = env.AGENT_IN_CHROME_SESSION_ID;
  if (explicit) return explicit;
  // 父进程可能只是个一次性启动器，那样的身份每次重启都不同（见文件头）
  const anchorPid = (anchor || clientPid)({ ppid }).pid;
  const tok = startToken(anchorPid);
  if (tok) {
    const key = `${anchorPid}-${tok}`;
    const fp = fingerprintOf(identity);
    // 客户端自己重启过 → key 全新，先看有没有同身份的旧 key 可以接着用
    if (fp) {
      const old = (inherit || makeInheritor())(key, fp, pid);
      if (old) return `s${old}`;
    }
    const doClaim = claim || makeClaimer();
    const got = doClaim(key, pid, fp);
    if (got) return `s${got}`;
  }
  return `s${pid}-${now().toString(36)}`;
}
