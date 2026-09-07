// 收进程的两条规矩，和它们唯一的实现。
//
// 起因是两条实测记账，都在 docs/OPEN-FLAKES.md / 本机记忆里：
//
//   · `pkill -f 'axd'`（test/reach.mjs 原来那一行）会打死这台机器上**每一个** helper —— 
//     别的 Claude 会话正在用的那个 `~/.agent-on-mac/runtime/bin/axd` 也在内。
//   · `pkill -f aom-fixture` / `pkill -x aom-mx-*` 会打死**别人正在托管**的那个 fixture。
//     实测抓到过：matrix 的 preflight 在风暴第 7 秒把 matrix-guard 的 fixture SIGTERM 掉，
//     报出来是「fixture 无痕自退」，查了半天像产品缺陷（docs/MATRIX-notes.md 第八节）。
//
// 所以全仓只允许两种收法：
//
//   1. **本进程自己起的 pid** —— `killPid(pid, label, proc)`。
//   2. **没人认领的孤儿** —— `reapOrphans(names)`：ppid == 1 才算。名字对、路径对都不够，
//      「上一轮残留」的准确判据是**没有活着的父进程**。
//
// 除此之外不许按名字杀。这个文件是唯一的实现，改判据只改这里。
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// 自己起的进程按 pid 收。
///
/// `proc` 是 spawn 的句柄时用它等 exit：被 SIGTERM 收掉的子进程在被 wait 之前是**僵尸**，
/// 而 `kill(pid,0)` 对僵尸照样成功——不等 exit 就会把每个 fixture 都误报成
/// 「没有响应 SIGTERM」并多补一发 SIGKILL。
export async function killPid(pid, label = "", proc = null) {
  if (!pid) return;
  try { process.kill(pid, "SIGTERM"); } catch {}
  if (proc) {
    const gone = await Promise.race([
      new Promise((r) => proc.on("exit", () => r(true))),
      sleep(4000).then(() => proc.exitCode !== null),
    ]);
    if (gone) return;
  } else {
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      try { process.kill(pid, 0); } catch { return; }
    }
  }
  try { process.kill(pid, "SIGKILL"); } catch {}
  if (label) console.log(`  (${label} pid ${pid} 没有响应 SIGTERM，已 SIGKILL)`);
}

/// 此刻符合「孤儿残留」判据的进程。三条**全部**要成立：
///   · basename 在 `names` 里（`foo*` 是前缀匹配）
///   · 路径形如 `<某个检出>/bin/<那个名字>` —— 每个 fixture 都是套件自己建进 bin/ 的
///   · **ppid == 1** —— 没有活着的父进程。有父进程 = 别人正在用，不动它。
export function findOrphans(names, { exclude = [] } = {}) {
  const exact = new Set(names.filter((n) => !n.endsWith("*")));
  const prefixes = names.filter((n) => n.endsWith("*")).map((n) => n.slice(0, -1));
  const skip = new Set(exclude);
  const out = [];
  let lines = [];
  try { lines = execSync("ps -Ao pid=,ppid=,comm=").toString().split("\n"); } catch { return out; }
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, ppid, path] = m;
    const name = path.split("/").pop();
    if (skip.has(name)) continue;
    if (!exact.has(name) && !prefixes.some((p) => name.startsWith(p))) continue;
    // axd 永远不在收割范围里：一个跑着的 helper 可能属于用户此刻的 agent 会话。
    if (name === "axd") continue;
    // 路径形如 `<某个检出>/bin/<名字>`。相对路径的两种写法也认（spawn 时给的是什么，
    // `ps -o comm=` 里就是什么）。打成 .app 包的 fixture 多一层壳，判据还是同一条：
    // 「套件自己建进这个检出的 bin/ 里的东西」。
    const bare = path.endsWith(`/bin/${name}`) || path === `bin/${name}` || path === `./bin/${name}`;
    const bundled = path.endsWith(`/bin/${name}.app/Contents/MacOS/${name}`)
      || path === `bin/${name}.app/Contents/MacOS/${name}`
      || path === `./bin/${name}.app/Contents/MacOS/${name}`;
    if (!bare && !bundled) continue;
    if (Number(ppid) !== 1) continue;
    out.push({ pid: Number(pid), path });
  }
  return out;
}

/// 收掉孤儿残留。返回收掉的那几个。`quiet` 时不打印（套件间清理每轮都跑，常态是 0 个）。
export function reapOrphans(names, { exclude = [], quiet = false, wait = true } = {}) {
  const doomed = findOrphans(names, { exclude });
  if (!doomed.length) return [];
  for (const { pid, path } of doomed) {
    if (!quiet) console.log(`  收掉没人认领的孤儿残留 pid ${pid} (${path})`);
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  if (wait) {
    try { execSync("sleep 1.2"); } catch {}
    for (const { pid, path } of doomed) {
      try { process.kill(pid, 0); } catch { continue; }
      // 卡住的 fixture 正是会吃掉下一个套件的那种，不让它留着。
      if (!quiet) console.log(`  孤儿 pid ${pid} (${path}) 没响应 SIGTERM —— SIGKILL`);
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
  return doomed;
}

/// 这个 MCP 客户端底下的那个 helper 的 pid。
///
/// `mcp/server.mjs` 把 `bin/axd` 作为**直接子进程** spawn，所以 `pgrep -P` 就是答案。
/// reach 套件要的「重启 helper」原来写的是 `pkill -f axd` —— 那会打死机器上每一个
/// helper，包括别的 agent 会话正在用的 `~/.agent-on-mac/runtime/bin/axd`。
export function helperPidOf(client) {
  const parent = client?.server?.pid;
  if (!parent) return null;
  let out = "";
  try { out = execSync(`pgrep -P ${parent} || true`).toString(); } catch { return null; }
  for (const pid of out.trim().split(/\s+/).filter(Boolean)) {
    let comm = "";
    try { comm = execSync(`ps -o comm= -p ${pid}`).toString().trim(); } catch { continue; }
    if (comm.split("/").pop() === "axd") return Number(pid);
  }
  return null;
}

// CLI：`node test/lib/procs.mjs reap <name> [name…]`。scripts/test.sh 的套件间清理用它，
// 于是 shell 与 node 两侧共用同一套判据（原来 shell 那边是一串 `pkill -x`）。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "reap") {
    const got = reapOrphans(rest, { quiet: false });
    if (!got.length) process.stdout.write("");
  } else {
    console.error("usage: procs.mjs reap <name|prefix*> …");
    process.exit(64);
  }
}
export { ROOT };
