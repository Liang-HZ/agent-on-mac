// 本机每一个 Electron / CEF 应用的 CDP 可用性：逐个实测。
//
// 规矩：
//   • 用户正开着的实例**不碰**——只验产品的 `already_running` 分支并记录（这条分支的
//     全部内容就是「端口是启动参数，接不上」）。绝不退出用户的应用。
//   • 没开着的按**产品路径**后台拉起（desktop_app {op:"open"} → LaunchServices，不 exec），
//     量端口就绪时间、open 返回体里的前台账本（自激活次数 / 是否被压住 / Space 切换），
//     再跑 read / click / screenshot 最小套，最后按 pid 收掉并核实真的没了。
//   • 点击落在**我们自己塞进页面的探针元素**上（一个 <button>，验完删掉），应用的内容
//     一个字符不改。
//
// 输出一张 TSV，直接贴进 docs/NO-FOREGROUND-ROUTES.md 与 docs/STACKS.md。
import { execSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startClient, sleep } from "../../../test/lib/client.mjs";

const DIRS = ["/Applications", "/System/Applications", `${process.env.HOME}/Applications`];
const kind = (p) => {
  const fw = join(p, "Contents/Frameworks");
  if (existsSync(join(fw, "Electron Framework.framework"))) return "electron";
  if (existsSync(join(fw, "Chromium Embedded Framework.framework"))) return "cef";
  return null;
};
function findApps() {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let ents = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.name.endsWith(".app")) {
        const k = kind(p);
        if (k) {
          let bid = "";
          try { bid = execSync(`/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" ${JSON.stringify(join(p, "Contents/Info.plist"))} 2>/dev/null || true`).toString().trim(); } catch {}
          out.push({ path: p, kind: k, name: e.name.replace(/\.app$/, ""), bundleId: bid });
        }
      }
      else if (e.isDirectory()) walk(p, depth + 1);
    }
  };
  for (const d of DIRS) walk(d, 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny" });
await c.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "survey", title: "survey", version: "0" } });

const apps = findApps();
const running = (await c.tool("desktop_app", { op: "list" })).apps || [];
// 用户开着的实例按 **bundle id** 认（列表里没有路径，而名字会重名）。
const runningById = new Map();
for (const a of running) if (a.bundleId) runningById.set(a.bundleId, a);

const only = process.argv.slice(2).filter((x) => !x.startsWith("-"));
const rows = [];
console.log(`${apps.length} Chromium-kernel app(s) found; ${runningById.size} running app records`);

for (const a of apps) {
  if (only.length && !only.some((o) => a.name.includes(o))) continue;
  const live = a.bundleId ? runningById.get(a.bundleId) : null;
  const row = { name: a.name, kind: a.kind, path: a.path, bundleId: a.bundleId };
  try {
    if (live) {
      row.state = "user-running";
      row.pid = live.pid;
      const o = await c.toolErr("desktop_app", { op: "open", app: a.name });
      row.cdp = JSON.stringify(o.ok?.cdp ?? o.error).slice(0, 160);
      row.branch = o.ok?.cdp?.unavailable ?? (o.ok?.cdp?.port ? `port ${o.ok.cdp.port} (${o.ok.cdp.portSource})` : "?");
      const st = await c.toolErr("desktop_app", { op: "stack", app: a.name });
      row.stack = st.ok?.stack ?? st.error?.slice(0, 60);
      row.channels = JSON.stringify(st.ok?.channels ?? null).slice(0, 300);
      row.recommended = JSON.stringify(st.ok?.recommended ?? st.ok?.routes ?? null).slice(0, 200);
      console.log(`${a.name}\tuser-running\t${row.branch}\tstack=${row.stack}`);
      rows.push(row);
      continue;
    }
    row.state = "launched";
    const t0 = Date.now();
    const o = await c.toolErr("desktop_app", { op: "open", app: a.path });
    row.openMs = Date.now() - t0;
    if (o.error) { row.error = o.error.slice(0, 200); console.log(`${a.name}\tOPEN FAILED\t${row.error}`); rows.push(row); continue; }
    const pid = o.ok.app?.pid;
    row.pid = pid;
    row.readyMs = o.ok.cdp?.readyMs ?? null;
    row.port = o.ok.cdp?.port ?? null;
    row.cdpUnavailable = o.ok.cdp?.unavailable ?? null;
    const fg = o.ok.foreground || {};
    row.selfActivationAttempts = fg.selfActivationAttempts;
    row.selfActivationSuppressed = fg.selfActivationSuppressed;
    row.spaceSwitches = fg.spaceSwitches;
    row.restoredMs = JSON.stringify(fg.restoredMs || []);
    row.gate = fg.gate;
    const st = await c.toolErr("desktop_app", { op: "stack", app: a.name });
    row.stack = st.ok?.stack ?? st.error?.slice(0, 60);
    row.channels = JSON.stringify(st.ok?.channels ?? null).slice(0, 300);
    row.recommended = JSON.stringify(st.ok?.recommended ?? st.ok?.routes ?? null).slice(0, 200);
    if (row.port) {
      // 应用起来到页面可读之间还要一会儿；等到 read 拿得到东西为止，上限 25s。
      let rd = null;
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const t1 = Date.now();
        rd = await c.toolErr("desktop_web", { pid, op: "read", maxElements: 20, maxText: 200 });
        if (rd.ok && (rd.ok.elements?.length || (rd.ok.text || "").length)) { row.readMs = Date.now() - t1; break; }
        await sleep(1000);
      }
      row.readElements = rd?.ok?.elements?.length ?? null;
      row.readErr = rd?.error?.slice(0, 120) ?? null;
      row.targets = rd?.ok?.targets ?? 1;
      if (rd?.ok) {
        // 探针：自己塞一个按钮进去，点它，验证事件真的落进渲染进程；验完删掉。
        const probe = await c.toolErr("desktop_web", { pid, op: "eval", expression:
          "(()=>{let b=document.getElementById('aom-survey');if(!b){b=document.createElement('button');b.id='aom-survey';b.textContent='aom survey probe';b.style.cssText='position:fixed;left:0;top:0;z-index:2147483647';b.onclick=()=>{window.__aomSurvey=(window.__aomSurvey||0)+1};document.body.appendChild(b);}return !!b})()" });
        row.probe = probe.ok?.value === true ? "ok" : (probe.error || "?").slice(0, 80);
        if (probe.ok?.value === true) {
          const t2 = Date.now();
          const clk = await c.toolErr("desktop_web", { pid, op: "click", selector: "#aom-survey" });
          row.clickMs = Date.now() - t2;
          const n = await c.toolErr("desktop_web", { pid, op: "eval", expression: "window.__aomSurvey||0" });
          row.clickLanded = n.ok?.value === 1;
          row.clickErr = clk.error?.slice(0, 100) ?? null;
          await c.toolErr("desktop_web", { pid, op: "eval", expression: "document.getElementById('aom-survey')?.remove(); delete window.__aomSurvey; true" });
        }
        const t3 = Date.now();
        const shot = await c.toolErr("desktop_web", { pid, op: "screenshot" });
        row.shotMs = Date.now() - t3;
        row.shotBytes = shot.ok?.bytes ?? null;
        row.shotErr = shot.error?.slice(0, 100) ?? null;
        if (shot.ok?.path) { try { execSync(`rm -f "${shot.ok.path}"`); } catch {} }
      }
    }
    console.log(
      `${a.name}\t${a.kind}\tport=${row.port ?? "-"}\tready=${row.readyMs ?? "-"}ms\t` +
      `read=${row.readElements ?? "-"}el/${row.readMs ?? "-"}ms\tclick=${row.clickLanded ?? "-"}/${row.clickMs ?? "-"}ms\t` +
      `shot=${row.shotBytes ?? "-"}B/${row.shotMs ?? "-"}ms\tselfAct=${row.selfActivationAttempts}\tspace=${row.spaceSwitches}\t${row.cdpUnavailable ?? ""}`
    );
  } catch (e) {
    row.error = String(e).slice(0, 200);
    console.log(`${a.name}\tERROR\t${row.error}`);
  } finally {
    if (row.state === "launched" && row.pid) {
      try { process.kill(row.pid, "SIGTERM"); } catch {}
      let gone = false;
      for (let i = 0; i < 20; i++) { await sleep(300); try { process.kill(row.pid, 0); } catch { gone = true; break; } }
      if (!gone) { try { process.kill(row.pid, "SIGKILL"); } catch {}; await sleep(600); }
      row.reaped = gone ? "sigterm" : "sigkill";
      await sleep(600);
    }
    if (!rows.includes(row)) rows.push(row);
  }
}
// 部分跑（命令行给了名字）写到自己的文件里：整轮那份是交付物，不该被一次三应用的复跑盖掉。
const out = join(
  dirname(fileURLToPath(import.meta.url)),
  only.length ? "electron-survey-last-partial.json" : "electron-survey.json");
writeFileSync(out, JSON.stringify(rows, null, 2));
console.log(`\nwrote ${out}`);
c.kill();
process.exit(0);
