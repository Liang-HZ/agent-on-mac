// PORTED from agent-in-chrome (same author, Apache-2.0), unchanged.
//
// Kept byte-identical to the sibling on purpose: everything below was learned
// from real clients misreporting themselves, and re-deriving it here would mean
// re-learning it the same expensive way. Re-sync from that repo rather than
// editing in place.
//
// 这一组标签页背后是「谁、在哪、在做哪一段对话」。
//
// ---------------------------------------------------------------------------
// 为什么光靠 clientInfo 不够
//
// MCP 握手的 `initialize` 里 clientInfo 是必填字段，客户端自报家门。Claude Code
// 报得很规矩（`{name:"claude-code", title:"Claude Code", version:"2.1.227"}`），
// 于是弹窗上原来直接显示 `title || name`。
//
// 但**同一家客户端的另一个入口报的是机器串**。实测 Claude 桌面端的「本地 agent 模式」：
//
//   {"name":"local-agent-mode-agent-in-chrome","title":null,"version":"1.0.0"}
//
// 那个 `agent-in-chrome` 是**我们自己**在它配置里的名字（用户改过名就跟着改），
// 跟哪家客户端毫无关系。用户看到的就是一句 `local-agent-mode-agent-in-chrome`——
// 比不显示还糟：它看起来像身份，实际一个字都没回答「谁在开这一组」。
//
// 「报机器串」不是孤例，是**没报 title 的客户端的常态**——name 报的往往是发协议帧
// 的那层中间件，version 跟着那层走（2026-08-13 真机实样）：
//
//   Qoder CN 1.23.0    {"name":"mcphost","title":null,"version":"0.1.0"}   ← 内嵌的 Go MCP host
//   Trae CN  3.3.83    {"name":"Trae","title":null,"version":"1.107.1"}    ← 版本是底下 VS Code 的
//   WorkBuddy          {"name":"connector:custom-mcp:agent-in-chrome","title":null,"version":"1.0.0"}
//                                                                          ← 连接器代理 + 我们自己的配置名
//
// 而且就算 clientInfo 报得好，它也只答得出品牌，答不出另外三件事：跑在 CLI 还是
// 桌面端、开在哪个仓库、这一段对话叫什么。同时开着四五个 Claude Code 会话时，
// 只写「Claude Code」和不写没有区别。
//
// ---------------------------------------------------------------------------
// 现在的做法：在本机取证，不做映射表
//
// MCP server 是客户端拉起的**子进程**，所以关于「谁拉起了我」的证据全在本机：
// 父进程链、自己的 cwd、客户端自己写在磁盘上的会话记录。四段身份各有各的证据：
//
//   品牌   clientInfo.title > 父进程链（.app 包名 / 裸进程名）> clientInfo.name
//          （name 常是中间件在自报，见上面的实样；title 才是郑重报的家门）
//   版本   跟品牌同源：clientInfo 的品牌配 clientInfo.version，.app 包的品牌配
//          Info.plist 的 CFBundleShortVersionString，裸进程名没有版本
//   形态   客户端自报的 entrypoint（只认 "cli"）> 父进程链上有没有终端
//   工作区 cwd 往上找 .git → 仓库名；找不到就用目录名。临时目录、隐藏目录下的
//          cwd 不算（那是客户端的管道工程，不是用户的项目）
//   会话名 客户端写在磁盘上的会话记录（Claude Code 系），或 WorkBuddy 的会话库
//          （活着的对话恰好一个时才归属，见 readWorkbuddySessionTitle）
//
// **一条映射表都不写。** 没有 `claude-code → Claude Code` 这种对照，也没有
// 「进程名 → 品牌」的白名单：那些是猜，猜错了会安静地显示成另一家的名字，而这
// 一整块东西唯一的用处就是认出是谁——**显示错了比不显示更坏**。所以每一段都有
// 「没证据就是 null」这条出口，宁可少显示一段，不许编。
//
// 仅有的两处按模式识别（informativeName）都不是猜品牌，是判定「这个字符串不含
// 身份信息」：`local-agent-mode-*` 前缀，和带冒号的命名空间串（`connector:…`）。
// 判错的代价只是退回去用父进程链的证据。
//
// ---------------------------------------------------------------------------
// 实测样本（2026-08-13，macOS 14.5，`ps -Ao pid=,ppid=,tty=,command=`）
//
//   Claude 桌面端的本地 agent 模式（就是上面报机器串的那个）
//     node …/server.mjs                                        tty ??
//       ← /Applications/Claude.app/Contents/Helpers/disclaimer …/mcp-launcher.sh
//       ← /Applications/Claude.app/Contents/MacOS/Claude       tty ??   ← 认到 .app 包名「Claude」
//
//   Claude Code（跑在桌面端里）
//     node …/mcp/server.mjs                                    tty ??
//       ← …/Application Support/Claude/claude-code/2.1.227/claude.app/Contents/MacOS/claude
//         --mcp-config {"mcpServers":{"agent-in-chrome":{"command":"node","args":["/…/mcp/server.mjs"]}}}
//     env 里还有 CLAUDE_CODE_ENTRYPOINT=claude-desktop、CLAUDE_CODE_HOST_SESSION_ID=local_…
//     引擎 argv 里嵌着我们的路径 —— `isLauncherFor` 必须**不**把它当启动器，否则锚点会
//     爬到 app 主进程上去（见 session-id.mjs 文件头第四次事故）
//
//   ZCode（另一家桌面端，argv0 没有路径）
//     node …/server.mjs ← zcode-cli ← zcode-host-local-1 ← ZCode（ppid=1，全程没终端）
//
//   Qoder（VS Code 系）
//     node …/server.mjs ← …/bin/aarch64_darwin/QoderCN start ← /Applications/Qoder CN.app/Contents/MacOS/Electron
//     ← 包名「Qoder CN」比可执行文件名「Electron」有用得多，所以认的是 .app 而不是 argv0
//     clientInfo 报的是内嵌的 mcphost 0.1.0；spawn 时 cwd=/（没有工作区，对的）
//
//   Trae CN（VS Code 系）
//     node …/server.mjs ← Trae CN Helper (Plugin).app（extensionHost）← /Applications/Trae CN.app/Contents/MacOS/Electron
//     spawn 时 cwd 是家目录 → 工作区照旧不显示；它的 env 里也没有工作区路径可取
//
//   WorkBuddy（连接器代理，config 里是 http proxy + 直连两条）
//     node …/server.mjs ← /Applications/WorkBuddy.app/Contents/MacOS/Electron …/daemon-app-server-entry.js --stdio
//     cwd 是 ~/.workbuddy/logs/mcp-runtime/custom-mcp_agent-in-chrome-0b59ed7c —— 隐藏目录，
//     不算工作区（readWorkspace 的噪音过滤就是为它加的）
//
// 终端里跑的客户端则会在链上撞见一个有 tty 的进程（`ttys001`），那就是 CLI。
// 这条判据比「进程名像不像 CLI」硬：有控制终端 = 从命令行起来的。

import fsMod from "node:fs";
import osMod from "node:os";
import path from "node:path";
import zlibMod from "node:zlib";
import { execFileSync } from "node:child_process";

import { isLauncherFor, winProcInfo } from "./session-id.mjs";

/** 字段一律截断后再往外发：这些值都来自别人（客户端字符串、目录名、会话标题） */
export function clip(v, max) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Windows 上「用户数据目录」的根：`%APPDATA%`（也就是 Roaming）。
 *
 * mac 的对应物是 `~/Library/Application Support`，那是一条**推得出来的**路径；
 * Windows 上它可以被重定向（域账号的漫游配置文件就是这么干的），所以先信环境变量
 * ——那是系统自己说的，比按家目录拼硬。环境变量缺了（服务/计划任务起的进程里可能
 * 没有）才退回 `<家>\AppData\Roaming` 这条默认布局。
 */
function appDataDir(env, home) {
  const a = typeof env?.APPDATA === "string" ? env.APPDATA.trim() : "";
  if (a && path.isAbsolute(a)) return a;
  return home ? path.join(home, "AppData", "Roaming") : "";
}

/**
 * 逐个进程查，查过的记下来。
 *
 * 一次 `ps -Ao` 拿全表也行，但实测这台机器上（约 700 个进程）要 **60ms**，而按 pid
 * 单查是 **1.6ms**——一条链最多走十来跳，逐级查反而快一个量级。这段代码在握手路径上，
 * 差的这几十毫秒是所有客户端每次拉起 server 都要付的。
 *
 * **Windows 上这个结论正好反过来**：那边没有 ps，只能起 wmic / PowerShell，一次
 * spawn 的固定开销就是 150ms 起（mac 上 ps 是 1.6ms），于是「一次全表」反而便宜
 * 一个量级。所以 win32 走 session-id.mjs 里那份带 TTL 的全表快照——数字和取舍
 * 记在那边的注释里，两个文件问的是同一张表，同一次 spawn 摊给所有调用方。
 *
 * 返回的对象只需要 `.get(pid)`，所以测试里直接塞一个普通 Map 就能替换掉整个进程层。
 */
export function procSource(exec = execFileSync) {
  const memo = new Map();
  return {
    get(pid) {
      if (!Number.isInteger(pid) || pid <= 1) return null;
      if (memo.has(pid)) return memo.get(pid);
      let v = null;
      try {
        if (process.platform === "win32") {
          // Windows 没有「控制终端」这个概念，进程表里也没有这一列——一律报 `??`，
          // 让 hasTty() 老老实实判否。形态改由 walkSurface 里那条「链上有没有
          // 控制台宿主」回答，不是把 tty 那条判据硬凑一个值出来糊弄过去
          const p = winProcInfo(pid, exec);
          if (p) v = { ppid: p.ppid, tty: "??", command: p.command };
        } else {
          const out = exec("/bin/ps", ["-o", "ppid=,tty=,command=", "-p", String(pid)], {
            encoding: "utf8",
            timeout: 2000,
          });
          const m = /^\s*(\d+)\s+(\S+)\s+([\s\S]*)$/.exec(String(out || "").trim());
          if (m) v = { ppid: Number(m[1]), tty: m[2], command: m[3].trim() };
        }
      } catch {
        // ps / wmic 不可用（容器、权限）：所有靠进程链的判断都退回 null，不猜
      }
      memo.set(pid, v);
      return v;
    },
  };
}

/** 有控制终端 = 这个进程是从命令行起来的。ps 对没有终端的进程打 `??` */
export function hasTty(tty) {
  return !!tty && tty !== "??" && tty !== "?" && tty !== "-";
}

/**
 * 从命令行里认出 macOS 的 .app 包名：`/Applications/Qoder CN.app/Contents/MacOS/Electron`
 * → `Qoder CN`。认包名而不是可执行文件名，因为后者常常是 `Electron` / `claude` 这种
 * 答不出品牌的东西。
 *
 * 包名可以带空格，所以没法先按空格切出 argv0；改为要求 `.app/Contents/MacOS/` 之前
 * 那一段像一条绝对路径（以 / 开头、中间不出现 ` -` 这种参数的样子）——参数里出现的
 * 包路径不会被当成本进程自己的。
 */
export function bundleName(command) {
  return bundleMatch(command)?.name || null;
}

/**
 * 同上，但连 .app 目录的路径一起给出——版本号要从它的 Info.plist 里读。
 *
 * 名字和版本取**最外层**的 .app：Electron 系的子进程常跑在
 * `Trae CN.app/Contents/Frameworks/Trae CN Helper (Plugin).app/…` 这种嵌套包里，
 * 「Trae CN Helper (Plugin)」不是品牌，版本号也只有外层主包的 Info.plist 是对的。
 */
export function bundleMatch(command) {
  const s = String(command || "");
  const marker = ".app/Contents/MacOS/";
  const i = s.indexOf(marker);
  // Windows 的路径里不会出现这一段，所以先把 mac 那条走完再分流：darwin 上一个
  // 字节都没变，而在 Windows 上跑 mac 的样本（单测夹具）也照旧认得出来
  if (i < 0) return process.platform === "win32" ? winBundleMatch(s) : null;
  const head = s.slice(0, i);
  if (!head.startsWith("/") || / -/.test(head)) return null;
  const outerHead = s.slice(0, s.indexOf(".app/")); // 首个 .app，⊆ head，校验被上面盖住
  const name = clip(outerHead.slice(outerHead.lastIndexOf("/") + 1), 40);
  return name ? { name, appDir: `${outerHead}.app` } : null;
}

/**
 * .app 包自己的版本号（Info.plist 的 CFBundleShortVersionString）。
 *
 * 为什么要它：clientInfo.version 报的是**发协议帧的那层**的版本——Qoder 报内嵌
 * mcphost 的 0.1.0，Trae 报底下 VS Code 的 1.107.1，都不是用户装的那个 App 的版本。
 * 品牌认的是 .app 包名时，版本也必须来自同一个包，否则就是「Qoder CN 0.1.0」这种
 * 两头拼错的话。
 *
 * 结果按 appDir 记忆化：App 版本在进程活着期间不会变，而这个函数在每帧的
 * 身份刷新路径上。
 */
const bundleVersionMemo = new Map();
export function readBundleVersion(appDir, { exec = execFileSync } = {}) {
  if (!appDir || typeof appDir !== "string") return null;
  if (bundleVersionMemo.has(appDir)) return bundleVersionMemo.get(appDir);
  let v = null;
  try {
    if (process.platform === "win32") {
      // Windows 没有 Info.plist，版本在 exe 的 VersionInfo 资源里，Node 读不了这个
      // 结构，只能借 PowerShell（实测约 0.4 秒）。**能这么干全靠上面那行记忆化**：
      // 同一个 exe 一个进程里只付一次，而且这条路在 composeAgent 上——不在握手
      // 路径上（见 probeLocal 里那句注释）。取不到就是 null，不拿别层的版本顶上。
      // 路径是从别人的命令行里解出来的，所以按 PowerShell 的单引号字面量转义
      // （内部的 ' 翻倍），不许拼裸串。
      if (!/\.exe$/i.test(appDir)) throw new Error("not an exe"); // 只认 winBundleMatch 给的那种
      const lit = `'${appDir.replace(/'/g, "''")}'`;
      const out = exec(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
          `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$i=(Get-Item -LiteralPath ${lit}).VersionInfo;[Console]::Out.Write([string]$i.ProductVersion)`,
        ],
        // stderr 丢掉：exe 不在了的时候 PowerShell 会往我们的 stderr 里刷一整块红字，
        // 而这里「读不到版本」的正确表现是安静地返回 null（同 mac 上 plutil 那条）。
        // windowsHide 是为了别在用户屏幕上闪一个控制台黑框（理由同 session-id.mjs）
        { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
      );
      v = clip(String(out || "").trim(), 20);
    } else {
      const out = exec(
        "/usr/bin/plutil",
        ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(appDir, "Contents", "Info.plist")],
        { encoding: "utf8", timeout: 2000 }
      );
      v = clip(String(out || "").trim(), 20);
    }
  } catch {
    // 读不到（包被删了、plutil 不在）就不显示版本，不许拿别层的版本顶上
  }
  bundleVersionMemo.set(appDir, v);
  return v;
}

/** 这些名字是运行时/壳，不是品牌——认到它们就当没认出来 */
const NOT_A_BRAND = new Set([
  "node", "node.js", "deno", "bun", "python", "python3", "java", "ruby", "perl",
  "electron", "sh", "bash", "zsh", "fish", "dash", "login", "tmux", "screen",
  "ssh", "sshd", "code", "cli", "main", "app", "helper", "launchd",
]);

/**
 * npm/pnpm 的 bin shim：`node …/node_modules/.bin/<name> …` 里的 <name>。
 *
 * argv0 是 node 时 plainName 认不出品牌，但 shim 路径里的名字是**包自己在 npm 里
 * 注册的命令名**——用户在终端敲的就是它（实测 DeepSeek Harness：
 * `node ~/.npm/_npx/…/node_modules/.bin/dsh web`，认出「dsh」）。证据等级和
 * .app 包名同类：都是安装物自己声明的名字，不是我们的映射表。
 *
 * 只认 `/node_modules/.bin/` 这一段：`~/.nvm/…/bin/claude` 这类裸 bin 目录不算——
 * 那里的名字 plainName 本来就拿得到（argv0 不是 node 时），而 argv0 是 node、
 * 脚本又不在 .bin 下的（WorkBuddy 的 daemon-app-server-entry.js）是内部管道，
 * 报出来就是机器串。
 */
export function binShimName(command) {
  const m = /[\\/]node_modules[\\/]\.bin[\\/]([\w.\-+]{2,40})(?:[\s]|$)/.exec(String(command || ""));
  if (!m) return null;
  const base = m[1].replace(/\.(cmd|exe|bat|ps1)$/i, "");
  if (!base || NOT_A_BRAND.has(base.toLowerCase())) return null;
  return clip(base, 40);
}

/** argv0 的裸名字（`ZCode` 这种改过 argv0 的 GUI 进程），认不出品牌就返回 null */
export function plainName(command) {
  const s = String(command || "").trim();
  if (!s || s.startsWith("-")) return null;
  const argv0 = s.split(/\s/)[0];
  const base = argv0.slice(argv0.lastIndexOf("/") + 1);
  if (!base || NOT_A_BRAND.has(base.toLowerCase())) return null;
  if (!/^[\w.\-+]{2,40}$/.test(base)) return null;
  return clip(base, 40);
}

// ---------------------------------------------------------------------------
// Windows 上的三张小表。**它们一个客户端品牌都不含**——这一点和文件头那条
// 「一条映射表都不写」不冲突：这里认的全是**系统自己的东西**（终端宿主、进程树的
// 收口、通用目录名），作用是「把不含身份信息的东西排除掉」，与 NOT_A_BRAND 同类。
// 认错的代价是少显示一段，不是显示成另一家。

/**
 * 控制台宿主：链上撞见它，等于 mac 上撞见了 tty。
 *
 * Windows 没有控制终端，`ps` 那条「有 tty = 从命令行起来的」在这儿是空的，但事实
 * 还在——**从命令行起来的进程，祖先里一定有一个终端**。所以认的仍然是一个确定的
 * 事实，不是「进程名像不像 CLI」那种猜。表里是系统自带的几个宿主，加上装机量大的
 * 第三方终端；漏了哪个终端的代价只是形态回落成 app，不会冒名顶替。
 */
const WIN_CONSOLE_HOSTS = new Set([
  "cmd.exe", "powershell.exe", "pwsh.exe", "wt.exe", "windowsterminal.exe",
  "conhost.exe", "openconsole.exe", "bash.exe", "sh.exe", "zsh.exe", "fish.exe",
  "mintty.exe", "git-bash.exe", "conemu.exe", "conemu64.exe", "alacritty.exe",
  "wezterm-gui.exe", "hyper.exe", "tabby.exe", "putty.exe", "wsl.exe",
]);

/**
 * 链的尽头——**Windows 的 launchd**。
 *
 * mac 上「ppid <= 1」一句话就收口了；Windows 的进程树没有这个收口：GUI 程序的父
 * 进程是 explorer.exe，服务的是 services.exe，它们的 ppid 都是正常数字，链会一路
 * 爬到系统进程上去。爬过去的后果不是慢，是**认出一个错的品牌**——`explorer`、
 * `svchost` 会被当成客户端的名字显示出来。
 */
const WIN_SHELL_ROOTS = new Set([
  "explorer.exe", "services.exe", "svchost.exe", "wininit.exe", "winlogon.exe",
  "csrss.exe", "smss.exe", "lsass.exe", "userinit.exe", "taskeng.exe",
  "taskhostw.exe", "runtimebroker.exe", "sihost.exe", "dllhost.exe",
]);

/** 这些目录名答不出品牌：安装根、通用子目录（纯版本号目录另有正则挡） */
const WIN_GENERIC_DIR = new Set([
  "program files", "program files (x86)", "programs", "windows", "system32",
  "syswow64", "bin", "bin64", "nodejs", "node_modules", ".bin", "scripts",
  "appdata", "local", "locallow", "roaming", "temp", "tmp", "users", "current",
  "dist", "build", "release", "debug", "resources", "app", "app-64", "win-unpacked",
]);

/**
 * Windows 命令行的 argv0（可执行文件路径），认不出返回 null。
 *
 * 不能按空格切：`C:\Program Files\…` 一切就断（mac 那边为同一个原因绕开了空格切分）。
 * 两种形状都认——带引号的按引号切，不带引号的只认到第一个 `.exe` 为止
 * （Windows 上 argv0 一定带扩展名）。`\??\C:\…` 是 NT 内部路径前缀，系统进程的
 * 命令行里常见，先剥掉。只认绝对路径（盘符或 UNC）：参数里出现的路径不会被
 * 当成本进程自己的，同 mac 上那条 `head.startsWith("/")` 的用意。
 */
export function winExePath(command) {
  const s = String(command || "").trim().replace(/^\\\?\?\\/, "");
  if (!s) return null;
  let exe = null;
  if (s[0] === '"') {
    const e = s.indexOf('"', 1);
    if (e > 1) exe = s.slice(1, e);
  } else {
    const m = /^(.*?\.exe)(?=\s|$)/i.exec(s);
    if (m) exe = m[1];
  }
  if (!exe) return null;
  exe = exe.replace(/\//g, "\\");
  if (!/^([A-Za-z]:\\|\\\\)/.test(exe)) return null;
  return exe;
}

/** argv0 的小写文件名。系统进程常常只报一个裸名字（`winlogon.exe`），那也要认得出 */
function winExeBase(command) {
  const s = String(command || "").trim().replace(/^\\\?\?\\/, "");
  let first = winExePath(s);
  if (!first) {
    const q = s[0] === '"' ? s.indexOf('"', 1) : -1;
    first = q > 1 ? s.slice(1, q) : s.split(/\s/)[0] || "";
  }
  const norm = String(first).replace(/\//g, "\\");
  return norm.slice(norm.lastIndexOf("\\") + 1).toLowerCase();
}

/**
 * Windows 上的同一件事：从命令行里认出**产品名**，认不出就 null。
 *
 * mac 认的是 `.app` 包名，因为包里的可执行文件常常叫 `Electron` / `claude`，答不出
 * 品牌。Windows 反过来：装出来的可执行文件名通常**就是**产品名
 * （`…\Programs\Trae CN\Trae CN.exe`、`…\AnthropicClaude\app-0.14.5\claude.exe`），
 * 而上一级目录反倒常是 `app-0.14.5` / `bin` 这种版本号和通用名。所以顺序是「先认
 * exe 名；认出来的是运行时/壳（NOT_A_BRAND，Electron 系就落这儿）才退到安装目录
 * 名」——和 mac 同一条原则（只取**安装物自己声明的名字**，不查映射表），只是两边
 * 哪一层带着名字正好相反。
 *
 * 三道刹车都是为了「宁可不显示，不许显示错」：`C:\Windows\` 底下的一律不认（系统
 * 自带的壳不是谁家的产品）；退到目录名时挡掉通用名和纯版本号目录；两级候选都要
 * 过一遍 NOT_A_BRAND。
 *
 * `appDir` 这儿给的是**可执行文件路径**（mac 给的是 .app 目录）。这个字段的唯一
 * 用处是回头读版本号，而 Windows 的版本号就在 exe 自己的 VersionInfo 资源里。
 */
export function winBundleMatch(command) {
  const exe = winExePath(command);
  if (!exe) return null;
  if (/^[A-Za-z]:\\Windows\\/i.test(exe)) return null;
  const cut = exe.lastIndexOf("\\");
  let name = exe.slice(cut + 1).replace(/\.exe$/i, "");
  if (!name || NOT_A_BRAND.has(name.toLowerCase())) {
    const dir = exe.slice(0, cut);
    name = dir.slice(dir.lastIndexOf("\\") + 1);
    if (!name || WIN_GENERIC_DIR.has(name.toLowerCase()) || /^[A-Za-z]*[-_. ]?\d[\d.]*$/.test(name)) return null;
  }
  if (NOT_A_BRAND.has(name.toLowerCase())) return null;
  // 名字可以带空格（`Trae CN`），但不许带分隔符、引号这类杂物
  if (!/^[\w.+-][\w.+ ()-]{0,39}$/.test(name)) return null;
  return { name: clip(name, 40), appDir: exe };
}

/**
 * 沿父进程链找形态与品牌的证据，先撞见哪个算哪个：
 *
 *   撞见有终端的进程          → CLI（从命令行起来的）
 *   撞见 .app 包             → 桌面端，顺带拿到包名当品牌候选
 *   一路走到 launchd 都没终端 → 桌面端（GUI 进程的典型形状，如 ZCode）
 *
 * 走不到任何一条（ps 不可用、链断了）就返回 null——不显示形态，也不猜。
 *
 * Windows 上两处不同，都是因为那边没有 tty 这个东西：
 *   · 「有终端」换成「撞见控制台宿主」（见 WIN_CONSOLE_HOSTS）；
 *   · **链走完了还没撞见宿主就是 app**。mac 上「一路到 launchd 都没终端」是 GUI
 *     进程的典型形状，Windows 上同一个事实的形状是「链上没有终端」——桌面客户端
 *     挂在 explorer.exe 底下，或者中间那层启动器已经退出（父进程查不到，链就断在
 *     那儿）。这两种在 mac 上都会落到「无证据」，在这儿要落到 app，否则 Windows
 *     的桌面客户端一律显示不出形态。
 *   · **但至少要看见过一个进程**。一个都没看见（wmic 和 PowerShell 都不可用）是
 *     「没有证据」，不是「没有终端」——那种情况照旧返回 null。把查不到进程表也说成
 *     app，就成了这个文件从头到尾在防的那件事：拿一个猜出来的值冒充取证结果。
 *   · 品牌不跟着这条兜底走：走到这儿说明 winBundleMatch 一路都没认出名字，那就是
 *     真没有证据，brand 保持 null——绝不拿 explorer / svchost 顶上。
 */
export function walkSurface(startPid, snap, { maxHops = 6 } = {}) {
  const win = process.platform === "win32";
  let pid = Number(startPid);
  let seen = 0;
  for (let hop = 0; hop < maxHops; hop++) {
    if (!Number.isInteger(pid) || pid <= 1) break;
    const p = snap.get(pid);
    if (!p) break;
    seen++;
    // 撞见终端时顺带认一下 bin shim：`node …/.bin/dsh web` 这种 CLI，argv0（node）
    // 答不出品牌，但 shim 名答得出——没有 shim 时照旧 brand: null，不猜
    if (win) {
      const host = winExeBase(p.command);
      if (WIN_CONSOLE_HOSTS.has(host)) return { surface: "cli", brand: binShimName(p.command), appDir: null, why: `${host}@${pid}` };
    }
    if (hasTty(p.tty)) return { surface: "cli", brand: binShimName(p.command), appDir: null, why: `${p.tty}@${pid}` };
    const b = bundleMatch(p.command);
    if (b) return { surface: "app", brand: b.name, appDir: b.appDir, why: win ? `${b.name}@${pid}` : `${b.name}.app@${pid}` };
    if (win && WIN_SHELL_ROOTS.has(winExeBase(p.command))) break; // 进程树的收口，等价于 mac 的 launchd
    if (!Number.isInteger(p.ppid) || p.ppid <= 1) {
      if (win) break; // Windows 上 ppid 0 是系统进程，plainName 会认出 `wininit` 这种假品牌
      return { surface: "app", brand: plainName(p.command) || binShimName(p.command), appDir: null, why: `launchd 直属、无终端@${pid}` };
    }
    pid = p.ppid;
  }
  if (win && seen) return { surface: "app", brand: null, appDir: null, why: "链上没有控制台宿主" };
  return { surface: null, brand: null, appDir: null, why: "无证据" };
}

/**
 * 进程链上谁写着 `--user-data-dir=<路径>`，就用它。
 *
 * 这是**运行中的那个实例亲口说的数据目录**——比任何按包名/品牌名推路径的办法都硬：
 * 它天然覆盖了自定义 data dir、portable 安装、同一个 app 开多份 profile 这些情形，
 * 而推路径的办法在这些情形下要么算错要么算不出。VS Code 系（Trae / Qoder / Cursor …）
 * 都是 Electron，这个开关就写在渲染/插件宿主进程的命令行里（实测 Trae CN 在**直接
 * 父进程**那一跳上）。
 *
 * 解析要点：**路径里可以有空格**（`…/Application Support/Trae CN`），而 ps 给的是
 * 拍平的一行，没法靠切空格断句。所以按 Chromium 的 argv 惯例切到下一个 ` --`，
 * 再拿存在性去兜底校验：切短了就退回整段。校验不过一律返回 null，不许半路猜。
 */
export function userDataDirFrom(startPid, snap, { fs = fsMod, maxHops = 6 } = {}) {
  let pid = Number(startPid);
  for (let hop = 0; hop < maxHops; hop++) {
    if (!Number.isInteger(pid) || pid <= 1) break;
    const p = snap.get(pid);
    if (!p) break;
    const i = String(p.command || "").indexOf("--user-data-dir=");
    if (i >= 0) {
      const rest = p.command.slice(i + "--user-data-dir=".length);
      const cut = rest.search(/ --[A-Za-z]/);
      for (const cand of [cut >= 0 ? rest.slice(0, cut) : rest, rest]) {
        const v = cand.trim();
        if (!path.isAbsolute(v)) continue; // Windows 的绝对路径是 C:\…，不能只认 "/"
        try {
          if (fs.statSync(v).isDirectory()) return v;
        } catch {}
      }
      return null; // 写着这个开关但值对不上任何真实目录：不猜
    }
    pid = p.ppid;
  }
  return null;
}

/**
 * 真正的客户端进程：跳过那些「只为拉起我们而存在」的一次性启动器（判据与 sid 那边
 * 共用一个 `isLauncherFor`，两处认的必须是同一个进程，否则身份和会话归属会对不上）。
 * 用的是同一张 ps 快照，一跳都不额外花进程。
 */
export function resolveClientPid(ppid, snap, self, { maxHops = 3 } = {}) {
  let pid = Number(ppid);
  for (let hop = 0; hop < maxHops; hop++) {
    const p = snap.get(pid);
    if (!p || !isLauncherFor(p.command, self)) return pid;
    if (!Number.isInteger(p.ppid) || p.ppid <= 1) return pid;
    pid = p.ppid;
  }
  return pid;
}

/**
 * 这一段对话开在哪。cwd 往上找 `.git`（worktree 里它是个文件，一样算），找到就报
 * 仓库/工作树的目录名；没有 git 就报 cwd 的目录名。
 *
 * 四种情况报 null：cwd 是 `/`（桌面端 chat 模式就是这样拉起 server 的，它本来就
 * 没有工作区）；cwd 就是家目录（那不是「哪个项目」，报出来是噪音）；cwd 在临时
 * 目录里；cwd 路径上有隐藏目录段。后两条是同一类：客户端把我们 spawn 在它自己的
 * 内部目录里（实测 WorkBuddy 给的是 `~/.workbuddy/logs/mcp-runtime/custom-mcp_…`），
 * 那是它的管道工程，不是用户开着的项目——显示出来是一句没人看得懂的机器串。
 * 代价是 `~/.config` 这类点目录下的真项目也不显示了：宁可少显示，不显示错。
 */
export function readWorkspace(cwd, { fs = fsMod, home = osMod.homedir(), tmp } = {}) {
  const start = typeof cwd === "string" && cwd ? path.resolve(cwd) : null;
  // Windows 上「/」resolve 成盘根 C:\，一样不算工作区
  if (!start || start === "/" || start === path.parse(start).root) return null;
  // tmp 显式传入时是对整张排除表的覆盖——测试的 fixture 就建在系统临时目录里
  // （Linux 的 os.tmpdir() 正是 /tmp），注入点若盖不掉写死的那两条，测试在
  // Linux 上必挂而 macOS 全绿（那里的 tmpdir 在 /var/folders 下），等于假的注入点
  // Windows 的路径不分大小写：`c:\users\…` 和 `C:\Users\…` 是同一个地方，按字面判等
  // 会让下面的临时目录排除和家目录刹车双双失效（%TEMP% 就在 %USERPROFILE% 底下，
  // 刹车一失效临时目录里的一切都会被冠上家目录仓库的名字）
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const sameAs = (a, b) => fold(a) === fold(b);
  const under = (p, base) => fold(p).startsWith(fold(base) + path.sep);
  const tmps = tmp !== undefined ? [tmp] : [osMod.tmpdir(), "/tmp", "/private/tmp"];
  for (const t of tmps) {
    const r = t && path.resolve(t);
    if (r && (sameAs(start, r) || under(start, r))) return null;
  }
  if (start.split(path.sep).some((seg) => seg.length > 1 && seg.startsWith("."))) return null;
  const homeAbs = home ? path.resolve(home) : null;
  let dir = start;
  for (let i = 0; i < 64; i++) {
    // 走到家目录就停：家目录本身（或更上层）的 .git 是 dotfiles 仓库 / 手滑 git init
    // 的产物，不是「用户开着的项目」。Windows 上这条不是洁癖是刚需——%TEMP% 就在
    // %USERPROFILE% 底下，家目录一旦是个仓库，临时目录里的一切都会被冠上它的名字。
    if (homeAbs && sameAs(dir, homeAbs)) break;
    try {
      if (fs.existsSync(path.join(dir, ".git"))) return { name: clip(path.basename(dir), 40), kind: "git" };
    } catch {}
    const up = path.dirname(dir);
    if (!up || up === dir) break;
    dir = up;
  }
  if (homeAbs && sameAs(start, homeAbs)) return null;
  return { name: clip(path.basename(start), 40), kind: "dir" };
}

/**
 * Claude Code 把每个活着的会话写成 `~/.claude/sessions/<pid>.json`，pid 就是客户端
 * 进程本身——也就是我们沿父进程链认出来的那个。实样（2026-08-13）：
 *
 *   {"pid":86247,"sessionId":"7e754b60-…","cwd":"/Users/…/agent-in-chrome",
 *    "version":"2.1.227","kind":"interactive","entrypoint":"claude-desktop",
 *    "name":"agent-in-chrome-07","nameSource":"derived"}
 *
 * 拿两样：`entrypoint`（CLI 还是别的入口，比进程链的推断硬）和 `name`（会话名——
 * 但 `nameSource:"derived"` 那种是拿目录名加随机后缀凑的，跟工作区那一段重复，
 * 不显示）。
 *
 * 文件按 pid 命名，而 pid 会被系统回收复用，所以读出来先核对 pid 对不对得上。
 */
export function readClientSessionFile(pid, { fs = fsMod, home = osMod.homedir() } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || !home) return null;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(home, ".claude", "sessions", `${pid}.json`), "utf8"));
    if (!d || typeof d !== "object" || Number(d.pid) !== pid) return null;
    return d;
  } catch {
    return null;
  }
}

/**
 * 桌面端里跑的 Claude Code：会话标题（用户在侧栏看到的那个自动生成的名字）由宿主
 * 管着，落在 `~/Library/Application Support/Claude/claude-code-sessions/<a>/<b>/<会话id>.json`，
 * 而**会话 id 就在我们自己的环境变量里**（`CLAUDE_CODE_HOST_SESSION_ID=local_…`，
 * 实测桌面端会把它传给 MCP 子进程）。中间那两级是账号/组织维度的目录，逐级列一下就找到了。
 *
 * 标题是对话开始后才生成的，而 server 往往在那之前就起来了，所以这个函数要能被反复调用
 * （调用方带 TTL 缓存），不能只在启动时读一次。
 */
export function readHostSessionTitle(hostSessionId, { fs = fsMod, home = osMod.homedir(), env = process.env } = {}) {
  const id = clip(hostSessionId, 100);
  if (!id || !/^[\w.-]+$/.test(id) || !home) return null;
  const root =
    process.platform === "win32"
      ? path.join(appDataDir(env, home), "Claude", "claude-code-sessions")
      : path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  const dirs = (p) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const a of dirs(root)) {
    for (const b of dirs(path.join(root, a))) {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(root, a, b, `${id}.json`), "utf8"));
        const t = clip(d?.title, 60);
        if (t) return t;
      } catch {}
    }
  }
  return null;
}

/**
 * WorkBuddy（CodeBuddy 系）的会话标题。它的证据链（2026-08-13 真机核实）：
 *
 *   - 拉起我们时 env 里带 `WORKBUDDY_CONFIG_DIR=~/.workbuddy`——「是不是 WorkBuddy、
 *     数据在哪」都由它自己说，不用猜；
 *   - `<dir>/sessions/<pid>.json` 是引擎进程记录（和 Claude Code 的 ~/.claude/sessions
 *     同一个形状）：`kind:"interactive"` 且 sessionId 是 uuid 的就是一段对话，
 *     pid 活着 = 对话活着（prewarm 池的假会话 sessionId 不是 uuid，天然被滤掉）；
 *   - 标题在 `<dir>/workbuddy.db`（SQLite）的 sessions 表里，custom_title 是用户
 *     手改的名字，优先于自动生成的 title。
 *
 * 归属规则：**活着的对话恰好一个时，它就是驱动我们的那个——这是事实不是猜测**；
 * 多个并发对话时这个 server 是全 app 共享的（调用帧里没有 _meta），分不出是谁，
 * 返回 null 不猜。读库用系统自带的 /usr/bin/sqlite3（-readonly，别的进程正写着
 * 也读得动），uuid 先验过形状再拼进 SQL。
 */
export function readWorkbuddySessionTitle({ env = process.env, fs = fsMod, exec = execFileSync, alive = pidAlive } = {}) {
  const dir = typeof env.WORKBUDDY_CONFIG_DIR === "string" ? env.WORKBUDDY_CONFIG_DIR : "";
  if (!path.isAbsolute(dir)) return null; // Windows 的绝对路径是 C:\…，不能只认 "/"
  const live = [];
  try {
    for (const f of fs.readdirSync(path.join(dir, "sessions")).slice(0, 100)) {
      if (!f.endsWith(".json")) continue;
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, "sessions", f), "utf8"));
        if (d?.kind !== "interactive") continue;
        const sid = String(d.sessionId || "");
        // ⚠ 安全边界，勿放宽：下面把 sid 直接拼进 SQL 字符串（sqlite3 CLI 不好参数化）。
        // 这条锚定正则只放行 UUID 形状的十六进制+连字符，引号进不来，注入不了。
        // 任何放宽（加通配、去锚点、允许别的字符）都会把这里变成 SQL 注入口。
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)) continue;
        if (!Number.isInteger(d.pid) || d.pid <= 1 || !alive(d.pid)) continue;
        live.push(sid);
      } catch {}
    }
  } catch {
    return null;
  }
  if (live.length !== 1) return null;
  try {
    const out = exec(
      // Windows 没有 /usr/bin：退而求 PATH 上的 sqlite3，没有就走 catch 返回 null（不显示，不编）
      process.platform === "win32" ? "sqlite3" : "/usr/bin/sqlite3",
      ["-readonly", path.join(dir, "workbuddy.db"), `select coalesce(custom_title, title) from sessions where id='${live[0]}' and deleted_at is null`],
      { encoding: "utf8", timeout: 2000 }
    );
    return clip(String(out || "").trim(), 60);
  } catch {
    return null;
  }
}

/** pid 还活着吗（同一用户下 kill 0 探活）。单拎出来是为了测试可注入 */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * clientInfo 里这个名字含不含身份信息（见文件头：桌面端本地 agent 模式报的是机器串）。
 * 带冒号的名字是命名空间化的机器标识（实测 WorkBuddy 的连接器代理报
 * `connector:custom-mcp:agent-in-chrome`——后半截还是我们自己在它配置里的名字），
 * 没有一家把品牌写成这样。
 */
export function informativeName(name) {
  const s = clip(name, 40);
  if (!s) return null;
  if (/^local-agent-mode-/i.test(s)) return null;
  if (s.includes(":")) return null;
  return s;
}

/**
 * 本机取证的那几段（品牌兜底、形态、工作区、会话记录位置）。跟 clientInfo 无关的
 * 部分在一个进程里是不变的，所以调用方算一次就够；会话标题另算（见上）。
 */
export function probeLocal({
  env = process.env,
  cwd = process.cwd(),
  ppid = process.ppid,
  self = process.argv[1],
  snap = null,
  fs = fsMod,
  home = osMod.homedir(),
  tmp,
  exec = execFileSync,
} = {}) {
  const s = snap || procSource(exec);
  const clientPid = resolveClientPid(ppid, s, self);
  const walked = walkSurface(clientPid, s, {});
  const clientCommand = s.get(clientPid)?.command || null;
  const file = readClientSessionFile(clientPid, { fs, home });

  // 客户端自报的入口比进程链的推断硬，但只认 "cli" 这一个值：其余的值是各家自己的
  // 枚举（claude-desktop / vscode / …），照着分类就又成了映射表，交给进程链去认
  const entrypoint = clip(file?.entrypoint || env.CLAUDE_CODE_ENTRYPOINT, 30);
  const surface = entrypoint === "cli" ? "cli" : walked.surface;

  // 工作区优先用客户端自己记的 cwd：它记的是「这段对话开在哪个项目」，而我们的 cwd
  // 只是它 spawn 我们时顺手给的（桌面端给的是 `/`）
  // tmp 不传就别造一个传下去：readWorkspace 把显式 tmp 当作对排除表的完全覆盖，
  // 这里替它填上 os.tmpdir() 会把默认表里另两条（/tmp、/private/tmp）弄丢
  const ws = readWorkspace(file?.cwd || cwd, tmp !== undefined ? { fs, home, tmp } : { fs, home });

  return {
    brandFallback: walked.brand,
    // 品牌认的是 .app 包时才有：版本号要从这个包的 Info.plist 里读（读的时机在
    // composeAgent，那条路不在握手上，见 readBundleVersion 的记忆化）
    brandAppDir: walked.appDir || null,
    surface,
    workspace: ws?.name || null,
    workspaceKind: ws?.kind || null,
    // 客户端自己在命令行里写的数据目录（Electron 系都有）。从**我们的直接父进程**
    // 起往上扫，不是从 clientPid 起：那个开关常常就挂在被 resolveClientPid 跳过的
    // 插件宿主那一跳上（实测 Trae CN 就是）
    userDataDir: userDataDirFrom(ppid, s, { fs }),
    // 会话标题的两条来源，都可能过一会儿才出现，所以只在这里定位、不在这里定值
    hostSessionId: clip(env.CLAUDE_CODE_HOST_SESSION_ID, 100),
    clientPid,
    // 客户端进程自己的命令行原文：dsh 这类靠 argv 认身份的读取器要用（见 isDshClient）
    clientCommand,
    sessionName: file && file.nameSource !== "derived" ? clip(file.name, 60) : null,
    why: walked.why,
  };
}

/**
 * 会话标题的**记忆化**：查到过就不再查第二次。
 *
 * 两家客户端的标题都是「首轮生成一次、之后不再变」（Trae 那行只在首轮打进日志，
 * ZCode 的 title_source=generated 也只写一次），而 refreshAgentInfo 是每帧都可能
 * 走到的路径——ZCode 那头要起一次 sqlite3 子进程，Trae 那头要 grep 几十 MB 的日志。
 * 没查到时也要记，靠 nextTryAt 退避，否则「这个会话还没生成标题」会变成每帧一次
 * 全量扫盘。key 用 `<家>:<会话id>`，不同客户端的 id 空间不会串。
 *
 * **连续查不到要指数退避**：Trae 那条路扫不中时要读完整个 logs 目录（本机 341 MB，
 * 实测 5.4 秒）。固定 20 秒重试 = 长期占着四分之一个核，而「查不到」恰恰是会长期
 * 成立的状态（离线时 Trae 根本不生成标题）。所以每失败一次翻倍，封顶 5 分钟；
 * 一旦查到就不再查（标题只生成一次）。
 */
const titleMemo = new Map();
const TITLE_MISS_BACKOFF_MS = 20_000;
const TITLE_MISS_BACKOFF_MAX_MS = 300_000;
const TITLE_MEMO_MAX = 200;
/** 第 n 次没查到之后，下一次最早什么时候再查 */
function missBackoff(misses) {
  return Math.min(TITLE_MISS_BACKOFF_MS * 2 ** Math.max(0, misses - 1), TITLE_MISS_BACKOFF_MAX_MS);
}
function memoTitle(key, lookup, now = Date.now()) {
  const hit = titleMemo.get(key);
  if (hit && (hit.title || now < hit.nextTryAt)) return hit.title;
  let title = null;
  try {
    title = lookup();
  } catch {
    title = null;
  }
  // 上限只是防失控：一个进程里出现 200 个不同会话 id 已经不正常了
  if (titleMemo.size >= TITLE_MEMO_MAX) titleMemo.clear();
  const misses = title ? 0 : (hit?.misses || 0) + 1;
  titleMemo.set(key, { title, misses, nextTryAt: now + missBackoff(misses) });
  return title;
}

/** 只给测试用：清掉记忆化，让同一进程里能连着验多种情形 */
export function resetTitleMemo() {
  titleMemo.clear();
  dshCwdMemo.clear();
}

/**
 * ZCode 的会话标题。**归属是协议级的，不靠猜**：它在每一次 tools/call 的
 * `params._meta` 里都带 `session_id`（实测样本见 server.mjs 的 sidFor 注释）：
 *
 *   {"session_id":"sess_3f1bc58e-…","turn_id":"turn_…","runtime_scope":"main"}
 *
 * 标题在它自己数据目录下的 `cli/db/db.sqlite` 的 session 表——桌面端和 CLI 共用这一个
 * 库，`v2/tasks-index.sqlite` 只是桌面端的索引，不用碰。
 *
 * **数据目录按 ZCode 自己的规则算，不写死 `~/.zcode`**（规则抄自它 app.asar 里的
 * `getDataBaseDir`/`resolveZcodeHome`）：
 *
 *   getDataBaseDir() = process.env.ZCODE_DATA_BASE_DIR?.trim() || process.env.HOME
 *   zcodeDir()       = join(getDataBaseDir(), ".zcode")
 *
 * 写死路径等于假设用户没改过，而这个假设一旦不成立，读到的就是**另一个安装**的库。
 *
 * 两处刻意的收窄：
 *   - **只认 runtime_scope != "subagent"**。subagent 的 id 形如
 *     `sess_subagent_agent_<uuid>`，它和主会话共用这一个 MCP 进程，而卡片上
 *     只有一行会话名——拿 subagent 的名字盖掉主会话的名字是显示错，不是少显示。
 *   - **只认 title_source 为 generated / custom**。ZCode 自己把来源写进了 schema
 *     （`check(title_source in ('default','first_input','generated','custom'))`），
 *     `first_input` 是首条输入原文、`default` 是占位，两者都没有信息量，
 *     显示出来只是把用户刚打的那句话又抄一遍。
 */
export function zcodeDataDir({ env = process.env, home = osMod.homedir() } = {}) {
  const base = typeof env.ZCODE_DATA_BASE_DIR === "string" ? env.ZCODE_DATA_BASE_DIR.trim() : "";
  return path.join(base || home, ".zcode");
}

export function readZcodeSessionTitle(meta, { env = process.env, home = osMod.homedir(), fs = fsMod, exec = execFileSync } = {}) {
  const id = meta && typeof meta === "object" ? String(meta.session_id || "") : "";
  // ⚠ 安全边界，勿放宽：id 来自 MCP 调用方给的 _meta.session_id（外部输入），下面直接
  // 拼进 SQL 字符串（sqlite3 CLI 不好参数化）。这条锚定正则只放行 sess_ + UUID 形状的
  // 十六进制+连字符，引号进不来，注入不了。放宽它（加通配、去锚点、允许别的字符）
  // 就等于开了 SQL 注入口——test-identity.mjs 有一条断言盯着「正则拒绝带引号的 id」。
  if (!/^sess_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  if (meta.runtime_scope && meta.runtime_scope !== "main") return null;
  const db = path.join(zcodeDataDir({ env, home }), "cli", "db", "db.sqlite");
  if (!fs.existsSync(db)) return null;
  return memoTitle(`zcode:${db}:${id}`, () => {
    const out = exec(
      // 同 readWorkbuddySessionTitle：Windows 没有 /usr/bin，退而求 PATH 上的
      // sqlite3；没装就抛进 memoTitle 的 catch，标题不显示（不猜、不编）
      process.platform === "win32" ? "sqlite3" : "/usr/bin/sqlite3",
      ["-readonly", db, `select title from session where id='${id}' and title_source in ('generated','custom')`],
      { encoding: "utf8", timeout: 2000 }
    );
    return clip(String(out || "").trim(), 60);
  });
}

/**
 * Trae / Trae CN 的会话标题。归属同样是协议级的——它每次 tools/call 都带：
 *
 *   {"callId":"…","chatSessionId":"6a7d7ebd8dd5dc6e3bd60c6c","messageId":"…",
 *    "isCurrentSession":true,"sessionType":"side_chat"}
 *
 * **标题不从库里读。** Trae 的会话库 `ModularData/ai-agent/database.db` 是
 * SQLCipher 整库加密的（`sqlite3` 直接报 file is not a database），密钥只在
 * libai_agent.dylib 内部派生。但它的 Rust 侧把生成结果**明文打进了自己的运行日志**：
 *
 *   INFO generate_session_title_and_icon: … generate_session_title_and_icon_cloud:
 *        session_id: "6a7d7ebd8dd5dc6e3bd60c6c", title: "查询杭州天气及预警", icon: "personal"
 *
 * 所以这条路完全绕开了加密库——不解密、不碰 Keychain，只读它自己写的日志。
 *
 * ---------------------------------------------------------------------------
 * 不扫全量：会话 id 自己就说了该去哪儿找
 *
 * 日志有 522 MB（本机两个 app 合计），从头翻一遍要 3.6 秒。但根本不用翻：
 *
 *   1. **chatSessionId 是 ObjectId 形状，前 4 字节就是会话创建的 Unix 时间戳。**
 *      实测对得上：`6a7d7ebd` → 16:22:21，日志里那行标题是 16:22:58（37 秒后）；
 *      `6a7d6ea1` → 15:13:37，标题在 15:16:48。`messageId` 同理。
 *   2. **一次 app 启动一个日志文件，文件名里带启动时刻的 epoch 毫秒**
 *      （`ai-agent_0_1786605039144_stdout.log`）。所以「哪个文件」是算出来的，
 *      不是扫出来的：取 epoch ≤ 创建时刻的最后一个。
 *   3. **文件内按时间递增**，于是可以按行首的 ISO 时间戳二分到创建时刻那个字节位置，
 *      再往后扫一个有界窗口（标题是首轮生成的，实测 37 秒 ~ 3 分钟到）。
 *
 * 实测：6ms / 33ms / 1ms（命中、命中、查无此会话），对比全量扫的 3.5 ~ 5.4 秒。
 * 快到可以同步做，于是后台扫、指数退避那套复杂度全都不需要了。
 *
 * ---------------------------------------------------------------------------
 * 数据目录是**问出来的，不是猜出来的**
 *
 * 早先这里写死了 `["Trae CN","Trae"]` 两个候选，按 `Library/Application Support/<品牌名>`
 * 拼路径，认不出品牌就两家都扫。那是错的，而且错法不止一种：
 *
 *   - 两家的日志混在一起按启动时刻排序，会选中**另一家**最后那份（国际版比这段 CN
 *     会话早），然后什么都找不到——是漏，不是慢；
 *   - 用户改过 `.app` 名字、或者装在非标准位置，拼出来的路径根本不存在；
 *   - 反过来也危险：Qoder CN 的包里同样有 `product.json`，光看「有没有这个文件」
 *     就会把它的包当成 Trae 的。
 *
 * 而拉起我们的那个进程早就把答案摆在那儿了，一条都不用猜。按可信度从高到低：
 *
 *   1. **`--user-data-dir=` 就写在父进程的命令行里**（见 userDataDirFrom）。这是运行
 *      中的那个实例**亲口说的**数据目录，不经过 `/Applications`、不推路径、不查表，
 *      还天然覆盖自定义 data dir / portable 安装 / 多 profile。实测 Trae CN 的这个
 *      开关就挂在我们的**直接父进程**（插件宿主）上。
 *   2. ps 不可用（容器、权限）时才退到包里的
 *      `Contents/Resources/app/product.json`：`nameLong`（`Trae` / `Trae CN`）**就是**
 *      `Library/Application Support/` 下那个目录名（两家都已实测对上）；包路径取自
 *      父进程链，或我们**自己 env 里**的 `RG_PATH`（Trae spawn 我们时带的，指向它
 *      包内的 ripgrep）。`applicationName` 不是 trae 开头就立刻放弃——那是别家的
 *      VS Code 分支（实测 Qoder CN 的包里同样有 product.json），不是「再找找看」。
 *
 * 两条都不成立就是 null：**绝不去别人的目录里翻**，也不去维护一张品牌→路径的映射表。
 *
 * 顺带记一笔，省得下次又去翻：`~/.trae` / `~/.trae-cn`（product.json 的
 * `dataFolderName`）确实存在，但里面只有 extensions / builtin / argv.json / toolhost，
 * **没有 logs 也没有会话**。VS Code 系就是这么分的：隐藏目录放扩展，
 * `Library/Application Support/<nameLong>` 放 user data（含 logs）。
 *
 * ---------------------------------------------------------------------------
 * 其余几处刻意如此的地方：
 *   - **多带一个文件当兜底**：会话在一次运行的末尾创建、标题落到重启后那份日志里，
 *     理论上可能（虽然没实测到）。代价只是多读几 MB，不值得为它赌。
 *   - **只认 isCurrentSession**：Trae 的侧边栏会话（sessionType:"side_chat"）和
 *     主会话共用一个 MCP 进程，理由同 ZCode 的 subagent。
 *   - 用户手动改过的标题只在加密库里，日志里没有——那种情况读到的是最初生成的
 *     那个名字。宁可显示一个旧的真名字，也不显示 null 之外的猜测。
 */
const TRAE_WINDOW_MS = 15 * 60_000; // 创建之后多久内的日志里找标题（实测 37s ~ 3min）
const TRAE_MAX_SCAN = 64 << 20; // 窗口再宽也不许读超过这么多字节
const LINE_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+[+-]\d{2}:\d{2})/;

/**
 * 拉起我们的那个 Trae 的数据目录。拿不到就是 null——不猜，也不去别家目录里翻。
 * `appDir` 来自父进程链；ps 不可用时退回我们自己 env 里的 RG_PATH（Trae spawn 我们
 * 时带的，指向它自己包内的 ripgrep）。
 */
export function traeDataDir({ userDataDir = null, appDir = null, env = process.env, fs = fsMod, home = osMod.homedir() } = {}) {
  // 最硬的一条：客户端自己在命令行里写的数据目录。有它就不用再推了
  if (typeof userDataDir === "string" && path.isAbsolute(userDataDir) && fs.existsSync(path.join(userDataDir, "logs"))) {
    return userDataDir;
  }
  const win = process.platform === "win32";
  // 退而求其次：从包里的 product.json 推。两条包证据**依次试**，不是二选一——进程链
  // 认到的 .app 未必是 Trae 的（中间可能隔着别家的启动器/宿主进程），那时不该就此放弃。
  // 绝对路径两种形状都认（POSIX 的 /… 和 Windows 的 C:\…），分隔符也两种都认
  //
  // Windows 上「包」不是 `.app` 目录而是**安装目录**，VS Code 系的布局也少一层
  // `Contents/`：`<安装目录>\resources\app\product.json`。两条证据跟着换形状——
  // 进程链给的 appDir 在那边是 exe 路径（见 winBundleMatch），取它所在的目录；
  // RG_PATH 指向包内的 ripgrep，从 `\resources\app\` 那一段切回安装目录。
  const rg = (win ? /^([A-Za-z]:[\\/].+?)[\\/]resources[\\/]app[\\/]/i : /^((?:\/|[A-Za-z]:[\\/]).+?\.app)[\\/]/).exec(
    String(env.RG_PATH || "")
  );
  let fromChain = null;
  if (typeof appDir === "string") {
    if (win) fromChain = /\.exe$/i.test(appDir) ? path.dirname(appDir) : null;
    else fromChain = appDir.endsWith(".app") ? appDir : null;
  }
  const bundles = [fromChain, rg ? rg[1] : null];
  for (const bundle of bundles) {
    if (!bundle) continue;
    let product;
    try {
      const rel = win ? ["resources", "app", "product.json"] : ["Contents", "Resources", "app", "product.json"];
      product = JSON.parse(fs.readFileSync(path.join(bundle, ...rel), "utf8"));
    } catch {
      continue; // 不是 VS Code 系的包，或者读不动
    }
    // 别家的分支也有 product.json（实测 Qoder CN 就有），认死是不是 Trae 家的
    if (!/^trae(-|$)/.test(String(product?.applicationName || ""))) continue;
    const name = clip(product?.nameLong, 40);
    // 反斜杠只在 Windows 上是分隔符，所以那道额外的刹车也只在那边加：mac 上的
    // 判据一个字节都不动
    if (!name || name.includes("/") || (win && name.includes("\\"))) continue;
    // VS Code 系在 Windows 上的 user data 就在 `%APPDATA%\<nameLong>`，和 mac 的
    // `~/Library/Application Support/<nameLong>` 一一对应（logs 也在里面）
    const dir = win ? path.join(appDataDir(env, home), name) : path.join(home, "Library", "Application Support", name);
    if (fs.existsSync(path.join(dir, "logs"))) return dir;
  }
  return null;
}

/** 候选日志文件，按启动 epoch 升序。文件名形如 ai-agent_0_<epochms>_stdout.log */
function traeLogFiles(dataDir, fs) {
  const out = [];
  const root = path.join(dataDir, "logs");
  let dirs;
  try {
    dirs = fs.readdirSync(root).filter((d) => /^\d{8}T\d{6}$/.test(d));
  } catch {
    return out;
  }
  for (const d of dirs) {
    const dir = path.join(root, d, "Modular");
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of names) {
      const m = /^ai-agent_\d+_(\d{10,16})_stdout\.log$/.exec(f);
      if (m) out.push({ file: path.join(dir, f), at: Number(m[1]) });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** 行首 ISO 时间戳所在的那个字节位置往后第一条完整行的时刻 */
function lineTimeAt(fs, fd, off, size) {
  const len = Math.min(4096, size - off);
  if (len <= 0) return null;
  const b = Buffer.allocUnsafe(len);
  fs.readSync(fd, b, 0, len, off);
  const s = b.toString("utf8");
  const nl = off === 0 ? -1 : s.indexOf("\n"); // 从头读时第一行本来就是完整的
  const m = LINE_TS.exec(s.slice(nl + 1));
  return m ? { t: Date.parse(m[1]), at: off + nl + 1 } : null;
}

/** 二分到「时刻 >= target」的那条行的字节位置。日志按时间递增，这一条是前提 */
function seekToTime(fs, fd, size, target) {
  let lo = 0;
  let hi = size;
  let best = 0;
  for (let i = 0; i < 40 && lo < hi; i++) {
    const mid = (lo + hi) >> 1;
    const p = lineTimeAt(fs, fd, mid, size);
    if (!p) {
      hi = mid; // 尾部没有完整行了
      continue;
    }
    if (p.t < target) {
      best = p.at;
      lo = p.at + 1;
    } else hi = mid;
  }
  return best;
}

/** 在一个文件的时间窗口里找这段会话的标题；同一会话被生成多次（重试）时取最后一条 */
function traeScanFile(fs, file, id, fromMs, budget) {
  const needle = `session_id: "${id}", title: "`;
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return { title: null, read: 0 };
  }
  try {
    const size = fs.fstatSync(fd).size;
    let off = fromMs === null ? 0 : seekToTime(fs, fd, size, fromMs);
    const buf = Buffer.allocUnsafe(1 << 22);
    let carry = "";
    let read = 0;
    let title = null;
    while (off < size && read < budget) {
      const n = fs.readSync(fd, buf, 0, buf.length, off);
      if (n <= 0) break;
      off += n;
      read += n;
      const chunk = carry + buf.toString("utf8", 0, n);
      const nl = chunk.lastIndexOf("\n");
      carry = nl < 0 ? chunk : chunk.slice(nl + 1); // 半行留到下一轮，别把它切坏
      const body = nl < 0 ? "" : chunk.slice(0, nl);
      let i = -1;
      while ((i = body.indexOf(needle, i + 1)) >= 0) {
        const e = body.indexOf('"', i + needle.length);
        if (e > 0) title = body.slice(i + needle.length, e);
      }
      if (title) break;
      // 窗口尽头：标题是首轮生成的，再往后翻就是在做无用功
      if (fromMs !== null) {
        const last = body.slice(body.lastIndexOf("\n") + 1);
        const m = LINE_TS.exec(last);
        if (m && Date.parse(m[1]) > fromMs + TRAE_WINDOW_MS) break;
      }
    }
    return { title: clip(title, 60), read };
  } catch {
    return { title: null, read: 0 };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export function readTraeSessionTitle(meta, { dataDir = null, fs = fsMod } = {}) {
  const id = meta && typeof meta === "object" ? String(meta.chatSessionId || "") : "";
  if (!/^[0-9a-f]{24}$/i.test(id)) return null; // Trae 的 session_id 是 24 位 hex（ObjectId 形状）
  if (meta.isCurrentSession === false) return null;
  if (!dataDir) return null; // 不知道是哪个 Trae 的目录，就什么都不读
  const createdMs = parseInt(id.slice(0, 8), 16) * 1000;
  if (!Number.isFinite(createdMs) || createdMs <= 0) return null;

  return memoTitle(`trae:${dataDir}:${id}`, () => {
    const files = traeLogFiles(dataDir, fs);
    // 会话创建时正在写的那一份，外加下一份兜底（跨重启的极端情形）
    let i = -1;
    for (let k = 0; k < files.length; k++) if (files[k].at <= createdMs) i = k;
    if (i < 0) return null; // 这段会话比现存的所有日志都早，找不回来了
    let budget = TRAE_MAX_SCAN;
    for (const c of [files[i], files[i + 1]]) {
      if (!c || budget <= 0) break;
      const r = traeScanFile(fs, c.file, id, c === files[i] ? createdMs : null, budget);
      if (r.title) return r.title;
      budget -= r.read;
    }
    return null;
  });
}

/**
 * DeepSeek Harness（dsh）的会话标题与工作目录。取证链（2026-08-19 真机核实，
 * @deepseek-ai/dsh 0.1.0-rc.6/rc.7 两版代码一致）：
 *
 *   - clientInfo 是硬编码的 {name:"dsh-mcp-client",version:"0.0.1"}（lib/index.js
 *     里 new Client 那行），又一个中间件机器串；tools/call **不带 _meta**
 *     （callToolUncached 的 params 只有 name/arguments）——协议级归属这条路是死的。
 *   - 「是不是 dsh」看拉起我们的进程自己的 argv：`node …/node_modules/.bin/dsh web`
 *     或路径里带 `@deepseek-ai/dsh/`。这是它自己的启动方式，不是猜。
 *   - 会话日志在 `~/.dsh/sessions/--<规范化cwd>--/session-<uuid>/session.jsonl.zstd`
 *     （dsh-session-persistence-jsonl 的固定布局；DSH_HOME 环境变量可挪家）。
 *     文件是**多个独立 zstd frame 拼接**（header 一帧 + 每批 append 一帧）——
 *     Node 的 zstdDecompressSync 只解第一帧，所以按 frame magic 切开逐帧解
 *     （实测 31 帧全解开；magic 在压缩流里撞出假阳性的概率是 2^-32 量级，
 *     解不动就跳过，不影响真帧）。
 *   - 首行 header 带 `cwd`（这段会话开在哪个项目——比我们自己的 cwd 硬：dsh 是
 *     常驻 web 进程，spawn 我们时给的 cwd 是它自己启动时的目录，跟会话无关）。
 *   - 标题是日志里的 `session/title` 事件，`data.source.kind` 有 fallback（截取
 *     用户首句凑的）/ provider（LLM 生成）/ user（手改，钉住）。**只认后两种**，
 *     理由同 ZCode 的 first_input：把用户刚打的那句话又抄一遍没有信息量。
 *     取**最后一条**——rename 会追加新事件，后到的才是现名。
 *
 * 归属规则与 WorkBuddy 同一条底线：**活跃的会话恰好一个时，它就是驱动我们的那个**。
 * dsh 的整个 web 进程共用这一条 MCP 连接（每个 server 一个插件实例、一个子进程），
 * 帧里又没有会话身份，多个会话同时活跃就分不出——返回 null，不猜。
 * 「活跃」= 日志文件最近 DSH_LIVE_WINDOW_MS 内被追加过：dsh 在 turn 开始就把
 * user/message 落盘，所以轮到我们被调用时，驱动会话的 mtime 一定是新的。
 */
const DSH_LIVE_WINDOW_MS = 10 * 60_000;
const DSH_MAX_LOG_BYTES = 32 << 20; // 再大的会话日志也不整读——那不是「一段对话」该有的体积
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function dshHome({ env = process.env, home = osMod.homedir() } = {}) {
  const d = typeof env.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
  return path.isAbsolute(d) ? d : path.join(home, ".dsh");
}

/** 拉起我们的是不是 dsh——看客户端进程自己的命令行，认它的 bin shim 或包路径 */
export function isDshClient(clientCommand) {
  const s = String(clientCommand || "");
  return /@deepseek-ai[\\/]dsh[\\/]/.test(s) || /[\\/]\.bin[\\/]dsh(\.cmd|\.exe|\.bat)?(\s|$)/.test(s);
}

/** 逐帧解开拼接的 zstd（Node ≥22.15 才有 zstd；没有就返回 null，上层不显示、不猜） */
export function decodeZstdFrames(buf, { zlib = zlibMod } = {}) {
  if (typeof zlib.zstdDecompressSync !== "function") return null;
  if (!Buffer.isBuffer(buf) || buf.length > DSH_MAX_LOG_BYTES) return null;
  const parts = [];
  let i = buf.indexOf(ZSTD_MAGIC);
  while (i >= 0) {
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(i))); // 只解从这里起的第一帧
    } catch {
      // 假阳性 magic（压缩数据里撞出来的）：跳过它接着找下一个
    }
    i = buf.indexOf(ZSTD_MAGIC, i + 4);
  }
  return parts.length ? Buffer.concat(parts).toString("utf8") : null;
}

/** header 的 cwd 按会话记忆化：它在会话建立时写死，永不再变，而解压不便宜 */
const dshCwdMemo = new Map();

/**
 * 恰好一个活跃会话时返回 { id, title, cwd }；分不出（0 个或多个活跃）就 null。
 * title 可能暂缺（LLM 标题是首轮之后才生成的）——cwd 先到先用，两者不互相拖累。
 */
export function readDshSession(local, { env = process.env, home = osMod.homedir(), fs = fsMod, now = Date.now() } = {}) {
  if (!local || !isDshClient(local.clientCommand)) return null;
  const root = path.join(dshHome({ env, home }), "sessions");
  const live = [];
  let dirs;
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs.slice(0, 500)) {
    let subs;
    try {
      subs = fs.readdirSync(path.join(root, d));
    } catch {
      continue; // 不是目录（散落的文件），或读不动
    }
    for (const s of subs) {
      if (!s.startsWith("session-")) continue;
      const file = path.join(root, d, s, "session.jsonl.zstd");
      try {
        const st = fs.statSync(file);
        if (now - st.mtimeMs <= DSH_LIVE_WINDOW_MS) live.push({ id: s, file });
      } catch {}
      if (live.length > 1) return null; // 已经分不出了，剩下的不用再看
    }
  }
  if (live.length !== 1) return null;
  const { id, file } = live[0];

  let cwd = dshCwdMemo.get(id);
  const title = memoTitle(`dsh:${file}`, () => {
    let text;
    try {
      text = decodeZstdFrames(fs.readFileSync(file));
    } catch {
      return null;
    }
    if (!text) return null;
    let found = null;
    for (const line of text.split("\n")) {
      // header 顺路取一次 cwd（第一行），标题事件按「最后一条 provider/user」定值
      if (cwd === undefined && line.includes('"type":"session"')) {
        try {
          const h = JSON.parse(line);
          if (h?.type === "session" && typeof h.cwd === "string") {
            cwd = h.cwd;
            if (dshCwdMemo.size >= TITLE_MEMO_MAX) dshCwdMemo.clear();
            dshCwdMemo.set(id, cwd);
          }
        } catch {}
      }
      if (!line.includes('"session/title"')) continue;
      try {
        const ev = JSON.parse(line);
        const kind = ev?.data?.source?.kind;
        if (ev?.type === "session/title" && (kind === "provider" || kind === "user")) {
          const t = clip(ev.data.title, 60);
          if (t) found = t;
        }
      } catch {}
    }
    return found;
  });
  // 标题还没查到、cwd 也还没缓存过：单独解一次首帧拿 header（memoTitle 在退避期
  // 不会执行上面的闭包，而 cwd 不该跟着标题一起等）
  if (cwd === undefined) {
    try {
      const first = zlibMod.zstdDecompressSync ? zlibMod.zstdDecompressSync(fs.readFileSync(file)) : null;
      const h = first ? JSON.parse(first.toString("utf8").split("\n")[0]) : null;
      cwd = h?.type === "session" && typeof h.cwd === "string" ? h.cwd : null;
    } catch {
      cwd = null;
    }
    if (dshCwdMemo.size >= TITLE_MEMO_MAX) dshCwdMemo.clear();
    dshCwdMemo.set(id, cwd);
  }
  return { id, title: title || null, cwd: cwd || null };
}

/**
 * Antigravity 的会话归属与工作目录。取证链（2026-09-05 真机核实，
 * Antigravity IDE 的 language_server_macos_arm 拉起我们）：
 *
 *   - **协议级归属是有的**：tools/call 的 params._meta 每帧都带（trace 实样）：
 *       {"antigravity.google/conversation_id":"cd33cae1-…",
 *        "antigravity.google/artifacts_dir":"…/.gemini/antigravity-ide/brain/cd33cae1-…",
 *        "progressToken":"…"}
 *     conversation_id 一段对话一个（UUID），跟 ZCode 的 session_id、Trae 的
 *     chatSessionId 同类；sid 的派生在 server.mjs 的 sidFor/noteRpcMeta。
 *
 *   - **工作区**不在 _meta 里，spawn cwd 也是 /（language server 的管道 cwd，跟
 *     ZCode 桌面端给 / 一个道理）。它写在**会话自己的库**里：
 *     `<~/.gemini/<数据目录名>/conversations/<conversation_id>.db` 的
 *     trajectory_metadata_blob（protobuf）里，紧跟在 conversation_id 那个字段后面
 *     的就是工作区 URI 字段——精确的字节形状和取法见下面 agUriByLength 那段。
 *     两段真机会话形状一致；没有工作区的会话（不开文件夹打开）没有这个字段。
 *     锚定 conversation_id 顺带躲开了库文件里提示词文本中的 file:// 干扰
 *     （实测那个干扰真的存在）。库是 WAL 的，sqlite3 -readonly 连不上（readonly
 *     连接建不出 -shm），所以这里**不做 sqlite**：对主库和 -wal 各做一次原始
 *     字节扫描——那个字段在会话创建时就落盘、此后永不变化，结果按会话 id 记住。
 *
 *   - **会话标题：本地没有证据**。会话库只存执行轨迹，brain/<id>/.system_generated/
 *     logs/transcript.jsonl 没有标题事件，state.vscdb 里只有按会话 id 命名的通知键
 *     ——标题只活在 UI/云端。按文件头那条底线：返回 null，不猜。
 */

/** 会话 id 进路径与提取流程前的锚（安全边界，勿放宽）：只放行 UUID 形状，`..`、`/`、
 * 引号一概进不来——id 来自 MCP 调用方给的 _meta，是外部输入 */
const AG_CONV_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Antigravity 的数据目录。language server 的 argv 里自报 `--app_data_dir antigravity-ide`
 * （实测）——跟 --user-data-dir 同一证据等级：运行中的那个实例亲口说的，天然覆盖
 * 数据目录改名/挪家。没报（ps 不可用等）就退到真机见过的那个名字，反正读不到就
 * 返回 null，不会瞎认。
 */
export function antigravityDataDir(clientCommand, { home = osMod.homedir() } = {}) {
  const m = /--app_data_dir[ =]([\w.-]+)/.exec(String(clientCommand || ""));
  // `[\w.-]+` 里 `.` 和 `-` 都在，所以 `--app_data_dir ..`（乃至 `--app_data_dir .`）
  // 会被原样 join 进去，跳出 ~/.gemini 到家目录本身——ps 里那行字面上归客户端进程，
  // 不是我们能担保的输入。名字里带 `..` 一律不认，退回真机见过的那个名字：
  // 失败方向是「读不到就返回 null」，比「按一个被拐走的目录去认工作区」轻得多
  const name = m && m[1] !== "." && !m[1].includes("..") ? m[1] : "antigravity-ide";
  return path.join(home, ".gemini", name);
}

/**
 * 会话库扫描结果按会话 id 记住：组合键在会话创建时就落盘，之后永不变化。
 * 没扫到也留 30 秒重试窗——首个工具调用可能跑在库落盘前面（同 subagentDirMemo
 * 的道理：把「还没有」记成永久，此后就真的再也认不出了）。
 */
const agWsMemo = new Map();
const AG_WS_MISS_MS = 30_000;
/** 会话库整份读进内存，超过这个大小就当读不到（长对话的库只会越写越大） */
const AG_DB_MAX = 256 << 20;

/**
 * _meta 里的 Antigravity 会话 id；不是它家的帧、或形状对不上返回 null。
 *
 * server.mjs 的 sidFor 也要这一条（会话 id 会被拼进扩展侧全局 sessions Map 的键），
 * 所以形状判据只此一处：两边各写一份正则，将来只改一边就是「一边收、一边不收」。
 */
export function antigravityConversationId(meta) {
  // 去空白再判：sid 那一路和这一路必须对同一个值给同一个答案，否则会出现
  // 「sid 按会话派生了、工作区却认不出」这种只差一个空格的分裂
  const id = meta && typeof meta === "object" ? String(meta["antigravity.google/conversation_id"] || "").trim() : "";
  return AG_CONV_RE.test(id) ? id : null;
}

/**
 * 这一帧的会话身份是谁报的、报的是什么。没有一段能用的就返回 null。
 *
 * 三家都在**每一帧**带自己的键（ZCode `session_id`、Trae `chatSessionId`、
 * Antigravity `antigravity.google/conversation_id`），所以判据只看键在不在，
 * 不猜、不按先后。顺序是固定的：一帧里同时出现两家（中间件把上游的 _meta
 * 原样透传下来时真的会），按这里的顺序定，不看谁先写进对象——键序是调用方的
 * 自由，拿它当判据等于让显示结果随对方的序列化实现变。
 *
 * 形状校验只在 Antigravity 这一段做（`antigravityConversationId` 那把锁）：
 * 它的 id 会被拼进会话库的文件路径，`..`、`/`、引号一概进不来。校验不过就当
 * 这一帧没报身份——回落，不硬拼。
 *
 * 只有 `progressToken` / `claudecode/toolUseId` 的帧不算身份：前者是进度通道，
 * 后者同一段对话里每次调用都不一样。把它们当身份会把正在跑的那段对话顶掉。
 */
export function metaSessionRef(meta) {
  const m = meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const zc = str(m.session_id);
  if (zc) return { id: zc, from: "_meta.session_id" };
  const tr = str(m.chatSessionId);
  if (tr) return { id: tr, from: "_meta.chatSessionId" };
  const ag = antigravityConversationId(m);
  if (ag) return { id: ag, from: "_meta.antigravity.google/conversation_id" };
  return null;
}

/**
 * 会话库里那段字节到底是什么形状（2026-09-05 在本机三个真库上逐字节核对）：
 *
 *   … 32 24 <36 字节 conversation_id> 3a 3a "file:///Users/…/onework-demo-self" 7a a8 03 …
 *     ↑     ↑len=36                   ↑     ↑len=58                            ↑     ↑len=424
 *     tag6,LEN                        tag7,LEN                                 tag15,LEN
 *
 * 也就是说**根本没有 `<id>::file://<uri>` 这把「组合键」**——那两个冒号是 protobuf 的
 * 框架字节撞出来的 ASCII：0x3a 既是「字段 7、长度前缀型」的 tag，又正好是长度 58，
 * 而 58 恰好是本机那条 `file://…` 的字节数。换一个长度的工作区，第二个「冒号」就变成
 * 别的字节——所以「把 `<id>::file://<uri>` 当一把组合键去搜」那种读法在本机之外一次
 * 都匹配不上，别再照那个模型改回来。同理，URI 后面那个多出来的 'z' 也不是垃圾：
 * 0x7a = 下一个字段（15，长度前缀型）的 tag，后面跟着 varint 424。
 *
 * 所以正路是**按长度前缀精确取**：id 之后紧跟 tag + varint 长度，取那么多字节就是完整
 * 的 URI，不猜字符集、不做存在性裁剪，尾巴上跟多少字节都不影响。
 *
 * id 在库里出现几十次（实测 40+），绝大多数后面跟的是别的字段（field 26 / field 21），
 * 认哪一处靠「取出来的字符串以 file:// 开头」这一条——不是靠位置，也不是靠先后。
 */

/** 读一个 protobuf varint（tag 和长度都用它）。超过 5 字节或读到头就算坏，返回 null */
function readVarint(buf, i) {
  let value = 0;
  for (let n = 0; n < 5; n++, i++) {
    if (i >= buf.length) return null;
    const b = buf[i];
    // 用乘法不用 <<：移到 28 位以上时位运算会翻成负数，而坏数据本来就能给出大值
    value += (b & 0x7f) * 2 ** (7 * n);
    if (b < 0x80) return { value, next: i + 1 };
  }
  return null;
}

/** URI 上限：挡住把半份库当成一条路径读回来 */
const AG_URI_MAX = 4096;

/**
 * id 的每一处出现都试一次，取紧跟其后的那个长度前缀字符串字段。
 * 取到的是**精确字节**，所以没有任何裁剪和字符集猜测。拿不到返回 null。
 */
function agUriByLength(buf, idBuf) {
  const idLen = idBuf.length;
  for (let at = buf.indexOf(idBuf); at >= 0; at = buf.indexOf(idBuf, at + 1)) {
    // id 自己也得是个长度前缀字符串（长度正好是 id 的字节数），否则多半啃在提示词
    // 文本里。判错的方向是「跳过这一处，接着找下一处」，不会认错
    if (at < 1 || buf[at - 1] !== idLen) continue;
    const tag = readVarint(buf, at + idLen);
    if (!tag || (tag.value & 7) !== 2) continue; // 紧跟的不是长度前缀型字段
    const len = readVarint(buf, tag.next);
    if (!len) continue;
    // 够放下 file:// 加至少一个字符、不越界、不超上限
    if (len.value < 8 || len.value > AG_URI_MAX || len.next + len.value > buf.length) continue;
    const val = buf.toString("utf8", len.next, len.next + len.value);
    if (!val.startsWith("file://")) continue;
    return val.slice("file://".length);
  }
  return null;
}

/**
 * URI 里的路径归一：百分号解码 + Windows 盘符。
 * 解码抛了就用原文——坏转义不该把整条路吞掉。
 */
function agUriToPath(raw) {
  let p;
  try {
    p = decodeURIComponent(raw);
  } catch {
    p = raw;
  }
  // Windows 的 file URI 是 `file:///C:/…`（VS 系还会把冒号写成 %3A），解码后都多出
  // 一个前导 `/`。两种写法在这里归一：`/C:/x` → `C:/x`
  return p.replace(/^\/([A-Za-z]:)/, "$1");
}

/**
 * 这段 Antigravity 会话开在哪个目录。拿不到（不是它家的帧 / 库读不了 / 没开文件夹 /
 * 形状不是上面那样）返回 null——**认不出就不显示，绝不猜**。
 */
export function readAntigravityWorkspace(meta, local, { fs = fsMod, home = osMod.homedir() } = {}) {
  const id = antigravityConversationId(meta);
  if (!id) return null;
  const hit = agWsMemo.get(id);
  if (hit && (hit.dir || Date.now() - hit.at < AG_WS_MISS_MS)) return hit.dir;
  let dir = null;
  const db = path.join(antigravityDataDir(local?.clientCommand, { home }), "conversations", `${id}.db`);
  const idBuf = Buffer.from(id);
  for (const file of [db, `${db}-wal`]) {
    let buf;
    try {
      // 先问大小再决定读不读：会话库是**长对话越写越大**的那种（本机实测已有 11MB
      // 的），整份读进内存只为找一个字段，上限必须挡在 readFileSync 前面——挡在后面
      // 等于该被跳过的那份已经完整占过一次内存了
      if (fs.statSync(file).size > AG_DB_MAX) continue;
      buf = fs.readFileSync(file);
    } catch {
      continue;
    }
    if (!buf.length || buf.length > AG_DB_MAX) continue;
    const uri = agUriByLength(buf, idBuf);
    if (uri === null) continue;
    const p = agUriToPath(uri);
    // **必须绝对路径**。非绝对的只可能是形状不对（或跨平台的盘符路径落在 posix 上），
    // 放它过去 readWorkspace 就会按**我们自己的 cwd** 解析——把别人家的仓库冠到这个
    // 会话头上，正是文件头说的那种「显示错了比不显示更坏」
    if (!path.isAbsolute(p)) continue;
    dir = p;
    break;
  }
  if (agWsMemo.size >= TITLE_MEMO_MAX) agWsMemo.clear();
  agWsMemo.set(id, { dir, at: Date.now() });
  return dir;
}

/**
 * 现在这一刻的会话标题。
 *
 * 顺序是**先协议级、后本机取证**，这一条不能反：`params._meta` 里带过来的会话 id
 * 是调用方自己说的「这一次调用属于哪段对话」，是唯一不含推断成分的证据；本机取证
 * 那几条（宿主文件、会话记录、WorkBuddy 的活会话计数）多少都带假设。
 *
 * 没有 meta 的客户端（Claude Code / WorkBuddy / Qoder …）行为一字不变，走原来那三条。
 *
 * **Qoder 不在这里。** 它的 tools/call 一个 `_meta` 字段都不发（实测：那份 trace 的
 * 父进程就是它的守护进程，时间和它自己日志里的工具调用只差 2 秒），而且整个 app
 * 共用一个 MCP server 进程，进程级也分不开。只能靠它日志里的 prompt 时间窗口去猜，
 * 两个会话同时在跑就分不出——按文件头那条底线，宁可返回 null。
 */
export function readSessionTitle(local, { fs = fsMod, home = osMod.homedir(), env = process.env, exec = execFileSync, alive = pidAlive, meta = null, dsh } = {}) {
  if (!local) return null;
  const zc = readZcodeSessionTitle(meta, { env, home, fs, exec });
  if (zc) return zc;
  const tr = readTraeSessionTitle(meta, { fs, dataDir: traeDataDir({ userDataDir: local.userDataDir, appDir: local.brandAppDir, env, fs, home }) });
  if (tr) return tr;
  // dsh 没有协议级身份（tools/call 不带 _meta），排在两家协议级之后。调用方
  // （readSessionIdentity）已经取过一次时直接复用，别为同一帧解两遍 zstd
  const ds = dsh !== undefined ? dsh : readDshSession(local, { env, home, fs });
  if (ds?.title) return ds.title;
  const t = readHostSessionTitle(local.hostSessionId, { fs, home });
  if (t) return t;
  const file = readClientSessionFile(local.clientPid, { fs, home });
  if (file && file.nameSource !== "derived") return clip(file.name, 60);
  const wb = readWorkbuddySessionTitle({ env, fs, exec, alive });
  if (wb) return wb;
  return local.sessionName || null;
}

/**
 * 标题 + 会话级工作区，一次归属两样都拿。
 *
 * 为什么工作区也要会话级：dsh 是**常驻进程**（web UI），spawn 我们时的 cwd 是它
 * 自己启动时所在的目录，跟「这段对话开在哪个项目」无关——真正的项目在会话日志的
 * header 里。probeLocal 那份工作区是进程级的、算一次就定死，所以这里另给一条
 * 会话级的出口；没有会话级证据的客户端返回 null，调用方照用进程级的那份。
 */
export function readSessionIdentity(local, { fs = fsMod, home = osMod.homedir(), env = process.env, exec = execFileSync, alive = pidAlive, meta = null, tmp } = {}) {
  if (!local) return { title: null, workspace: null, workspaceKind: null };
  const ds = readDshSession(local, { env, home, fs });
  const title = readSessionTitle(local, { fs, home, env, exec, alive, meta, dsh: ds });
  // tmp 不传就别造一个传下去——理由同 probeLocal 里那句：显式 tmp 是对排除表的完全覆盖
  // Antigravity 的会话级工作区在它自己的会话库里（会话 id 每帧随 _meta 来），同 dsh
  // 的会话 cwd 一类：都是「这段对话开在哪个项目」，比 spawn 时的 cwd 硬
  const agDir = readAntigravityWorkspace(meta, local, { fs, home });
  const wsDir = ds?.cwd || agDir;
  const ws = wsDir ? readWorkspace(wsDir, tmp !== undefined ? { fs, home, tmp } : { fs, home }) : null;
  return { title, workspace: ws?.name || null, workspaceKind: ws?.kind || null };
}

/**
 * 拼出发给扩展的那个 agent 对象。`name/title` 是客户端自报的原文（照旧原样带上，
 * 排查时要看得见客户端到底报了什么），`brand/version/surface/workspace/session`
 * 是给人看的那几段。一段证据都没有就返回 null——帧里连 agent 键都不加，老行为原样。
 *
 * 品牌的优先级是 **title > 父进程链 > name**：
 *   - title 是协议里专门留给「人看的名字」的字段，客户端报了它就是郑重报过家门
 *     （Claude Code 报「Claude Code」）；
 *   - 没报 title 的，父进程链认到的 .app 包名 / 裸进程名比 name 可信——name 常常
 *     是**发协议帧的那层中间件**在自报（实测：Qoder 里报的是内嵌的 mcphost，
 *     WorkBuddy 的连接器代理报 connector:custom-mcp:*），显示出来就是冒名顶替；
 *   - 链上一点证据都没有（ps 不可用、真的是裸 CLI）才轮到 name——真拿 mcphost
 *     CLI 当客户端的人，看到「mcphost」是对的。
 *
 * 版本号必须跟品牌**同源**：品牌来自 clientInfo 就用 clientInfo.version，来自
 * .app 包就读包的 Info.plist（Trae 的 clientInfo.version 是底下 VS Code 的
 * 1.107.1，它自己的版本 3.3.83 只有包里有），来自裸进程名就没有版本。两头各取
 * 一段拼出「Qoder CN 0.1.0」这种话，比不显示还糟。
 */
export function composeAgent(clientInfo, local, sessionTitle, { exec = execFileSync } = {}) {
  const name = clip(clientInfo?.name, 40);
  const title = clip(clientInfo?.title, 40);
  const chainBrand = local?.brandFallback || null;
  const brand = title || chainBrand || informativeName(name) || null;
  let version = null;
  if (brand) {
    if (brand === title || !chainBrand) version = clip(clientInfo?.version, 20);
    else version = local?.brandAppDir ? readBundleVersion(local.brandAppDir, { exec }) : null;
  }
  const a = {
    name,
    title,
    version,
    brand,
    surface: local?.surface || null,
    workspace: local?.workspace || null,
    workspaceKind: local?.workspaceKind || null,
    session: clip(sessionTitle, 60),
  };
  if (!a.brand && !a.name && !a.title && !a.workspace && !a.session) return null;
  return a;
}
