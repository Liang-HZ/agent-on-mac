// 应用对象通道（desktop_web）：Electron / CEF 应用经 DevTools 协议被驱动，全程不抢前台。
//
// 被测应用是运行时探测出来的，不写死任何名字：/Applications 下 bundle 结构是 Electron /
// CEF、且**此刻没在跑**的应用（用户开着的那个绝不碰——接不上 CDP，退出它更不行），
// 按 bundle 大小从小到大试，最多三个；一个都没有就整套 SKIP 并明说。也可用
// AOM_WEB_APP=<名字> 指定。
//
// 对应用本身只做只读的事：验证 click / type / key 用的是我们经 eval 塞进页面的探针
// 元素（一个按钮、一个输入框，挂在 body 末尾、验完就删），点的、打的都落在探针上，
// 应用的内容一个字符不改。这样在任何一个 Electron 应用上都能证明「事件真的送达渲染
// 进程」，而不必知道那个应用的界面长什么样。
//
// 前台：Electron 启动必自激活（NO-FOREGROUND-ROUTES 实验三），由 FrontGuard 在毫秒级
// 还回；这里用 100ms 采样器旁观整段，断言的是「采样器一次翻转都没看见」+ open 结果里
// focusRestored 为真——两条一起才是「用户没被打断」。
import { execSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { startClient, check, failures, skipHid, skips, sleep, ROOT } from "./lib/client.mjs";
import { helperPidOf } from "./lib/procs.mjs";

const SAMPLER_SRC = join(ROOT, "docs/experiments/no-foreground/front.swift");
const SAMPLER = join(ROOT, "bin", "aom-front");
if (!existsSync(SAMPLER) || statSync(SAMPLER).mtimeMs < statSync(SAMPLER_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${SAMPLER}" "${SAMPLER_SRC}"`, { stdio: "inherit" });
}

// 删除类确认闸的答案固定为「拒绝」（env 缝，见 helper 的 TEST_SEAM_CONFIRM）。这一跑里
// 唯一会被判成删除的就是下面那两个写着「删除」/「Delete」的网页控件（审计 A-7），别的
// op 一个都不命中词表，所以这个默认答案不影响其余断言。
const c = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "deny" });
await c.rpc("initialize", {
  protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" },
});

// ---------------------------------------------------------------------------
// 第二段：我们自己的 Electron fixture（test/fixture/electron）。
//
// 上面那段测的是「随便一个装在这台机器上的 Electron 应用，这条通道通不通」——被测对象
// 是运行时找的，所以只能对它做只读的事 + 一个探针元素。下面这段反过来：fixture 是我们
// 写的，界面已知、还带一个**挑衅开关**（每 3 秒自己弹一扇新窗口），所以能测三件在随机
// 应用上测不了的事：
//   1. 应用自己开新窗口时，target 有没有被悄悄换掉（缺陷 4）
//   2. op:"drag"——真的 press/move/release，不是页面里 dispatch 一个 MouseEvent（缺陷 5）
//   3. op:"wait"——通知驱动，不是我们这边轮询（缺陷 6）
// 外加审计 A-1 的端到端：接管 / 别家托管之下，写操作该被拒、读该照常。
// ---------------------------------------------------------------------------
const times = {};
const FIXTURE = join(ROOT, "test/fixture/electron/dist/aom-mx-electron.app");

/// 走命令收件箱翻托管锁的模式（菜单栏面板走的是同一条路）。不需要前台、不点任何东西。
async function setLockMode(client, pid, cmd) {
  const sid = (await client.tool("desktop_session", { op: "status" })).me?.session;
  if (!sid) return false;
  const dir = process.env.AGENT_ON_MAC_STATE_DIR || join(homedir(), ".agent-on-mac");
  writeFileSync(join(dir, "agents", `${sid}.cmd`), JSON.stringify({ cmd, pid }) + "\n");
  const want = cmd === "take_over" ? "user" : "agent";
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    const locks = (await client.tool("desktop_session", { op: "status" })).locks || [];
    if (locks.some((l) => l.pid === pid && l.mode === want)) return true;
  }
  return false;
}

async function fixturePhase() {
  if (!existsSync(FIXTURE)) {
    try {
      execSync(join(ROOT, "test/fixture/electron/build.sh"), { stdio: "inherit" });
    } catch {}
  }
  if (!existsSync(FIXTURE)) {
    skipHid("fixture phase — test/fixture/electron is not built (npm install for Electron failed?)");
    return;
  }
  console.log("\n---- fixture phase: target tracking / drag / wait / gates ----");
  const r = await c.toolErr("desktop_app", { op: "open", app: FIXTURE });
  if (r.error) {
    skipHid(`fixture phase — could not open the Electron fixture: ${r.error.slice(0, 200)}`);
    return;
  }
  const fpid = r.ok.app?.pid;
  const port = r.ok.cdp?.port;
  check("the fixture opens with a DevTools port", Number.isInteger(port), JSON.stringify(r.ok.cdp));
  if (!fpid || !port) {
    if (fpid) { try { process.kill(fpid, "SIGTERM"); } catch {} }
    return;
  }
  const F = { pid: fpid };
  const w = (a) => c.toolErr("desktop_web", { ...F, ...a });

  // ---- 0. cdp 白名单（审计 A-3）--------------------------------------------
  // `desktop_app {op:"open", cdp:false}` 在 schema 里写着，却被 server 的防拼错白名单
  // 拒成「"cdp" is not a parameter of desktop_app」。白名单补上之后这里验两件事：
  // 参数收得下，而且它**真的关掉了端口**——不是收下之后被忽略。
  {
    const off = await c.toolErr("desktop_app", { op: "open", app: FIXTURE, cdp: false });
    check(
      "desktop_app {op:\"open\", cdp:false} 收得下这个参数（不再被当成拼写错误拒掉）",
      !/is not a parameter/.test(off.error || ""), (off.error || "").slice(0, 160)
    );
    if (!off.error) {
      const offPid = off.ok.app?.pid;
      check(
        "cdp:false 拉起的进程没有调试端口，而且返回体说明了为什么（短码 disabled_by_caller）",
        !off.ok.cdp?.port && off.ok.cdp?.unavailable === "disabled_by_caller"
          && /cdp:false/.test(off.ok.cdp?.why || ""),
        JSON.stringify(off.ok.cdp ?? { none: true, alreadyRunning: off.ok.alreadyRunning }).slice(0, 240)
      );
      // 这条通道对它真的不通——不是「返回体里少写一个字段」而已。
      if (offPid && offPid !== fpid) {
        const noWeb = await c.toolErr("desktop_web", { pid: offPid, op: "read", maxElements: 1 });
        check(
          "…而且 desktop_web 对它确实接不上（cdp_unavailable）",
          /cdp_unavailable/.test(noWeb.error || ""), (noWeb.error || "").slice(0, 160)
        );
      }
      // 同一个进程（open 认出它已经在跑）——所以这条断言问的是端口，不是又起了一个。
      if (offPid && offPid !== fpid) { try { process.kill(offPid, "SIGTERM"); } catch {} }
    }
    check("对照：默认（cdp 不传）就是有端口的那一档", Number.isInteger(port), String(port));
  }
  const evalv = async (expr) => (await w({ op: "eval", expression: expr })).ok?.value;
  const status = () => evalv("document.getElementById('mx-status').textContent");
  const count = async () => Number(String(await evalv("document.getElementById('mx-count').textContent")).replace("count: ", ""));
  try {
    for (let i = 0; i < 60; i++) {
      if ((await w({ op: "eval", expression: "!!document.getElementById('mx-status')" })).ok?.value === true) break;
      await sleep(250);
    }
    check("the fixture page is reachable over CDP", (await evalv("document.title")) === "MX Web");

    // ---- 1. drag：真事件，不是页面里 dispatch 一个 MouseEvent ------------------
    const t0 = Date.now();
    const dr = await w({ op: "drag", selector: "#mx-dragsrc", toSelector: "#mx-droptarget" });
    times["drag"] = Date.now() - t0;
    check("op drag reports a real press/move/release path",
      !dr.error && dr.ok?.method === "mouse" && dr.ok?.steps >= 2, dr.error || JSON.stringify(dr.ok));
    // 页面判定的是「在 dragsrc 上 mousedown、在 droptarget 上 mouseup」——只有事件真的
    // 按坐标送到渲染进程才会写成 drop:ok（落在别处是 drop:miss）。
    check("...and the page records drop:ok, so the events landed where they were aimed",
      (await status()) === "status: drop:ok", await status());
    const dragNoEnd = await w({ op: "drag", selector: "#mx-dragsrc" });
    check("a drag with no end point is refused up front", /op drag needs an end/.test(dragNoEnd.error || ""), dragNoEnd.error);
    const dragByPoint = await w({ op: "drag", x: 20, y: 20, toX: 24, toY: 24 });
    check("a drag by coordinates is accepted too", !dragByPoint.error, dragByPoint.error);

    // ---- 2. wait：通知驱动 ----------------------------------------------------
    await w({ op: "click", selector: "#mx-delay" });   // 500ms 之后才出现的元素
    const t1 = Date.now();
    const wt = await w({ op: "wait", selector: "#mx-delayed", timeout: 4000 });
    times["wait(delayed 500ms)"] = Date.now() - t1;
    check("op wait is woken by a page notification, not by polling",
      wt.ok?.matched === true && wt.ok?.wokeOn === "notification", JSON.stringify(wt.ok || wt.error));
    // 这条是这个动词存在的理由：AX 侧的 until 读 1 次，CDP 侧原来只能自己 80ms 一轮。
    check("...and it costs 2 page round-trips (install + tear down), not one per poll",
      wt.ok?.evals === 2, JSON.stringify({ evals: wt.ok?.evals, ms: wt.ok?.ms }));
    const wtNow = await w({ op: "wait", selector: "#mx-delayed", timeout: 2000 });
    check("a condition that already holds returns immediately, in one round-trip",
      wtNow.ok?.wokeOn === "immediate" && wtNow.ok?.evals === 1, JSON.stringify(wtNow.ok));
    const wtText = await w({ op: "wait", text: "MX Delayed", timeout: 2000 });
    check("wait by page text works too", wtText.ok?.matched === true, JSON.stringify(wtText.ok || wtText.error));
    // 让它 300ms 之后消失，再等「不见了」——不是等一个本来就不在的东西。
    await w({ op: "eval", expression: "setTimeout(()=>document.getElementById('mx-delayed').remove(), 300); 1" });
    const t2 = Date.now();
    const wtGone = await w({ op: "wait", selector: "#mx-delayed", state: "gone", timeout: 4000 });
    times["wait(gone)"] = Date.now() - t2;
    check("state:gone is woken when the element actually disappears",
      wtGone.ok?.matched === true && wtGone.ok?.wokeOn === "notification",
      JSON.stringify(wtGone.ok || wtGone.error));
    const wtMiss = await w({ op: "wait", selector: "#nothing-like-this", timeout: 1000 });
    check("a wait that never comes true says timeout, and says so as data not an error",
      wtMiss.ok?.matched === false && wtMiss.ok?.wokeOn === "timeout", JSON.stringify(wtMiss.ok || wtMiss.error));
    const wtBad = await w({ op: "wait", timeout: 500 });
    check("a wait with no condition is refused (and never takes a JS predicate)",
      /op wait needs/.test(wtBad.error || ""), wtBad.error);

    // ---- 2b. cmd+a：编辑命令这条路真的改了字段的选区 --------------------------
    await w({ op: "type", selector: "#mx-field", text: "hello world", clear: true });
    const selKey = await w({ op: "key", key: "a", modifiers: ["meta"] });
    const sel = await w({ op: "eval", expression: "(()=>{const e=document.getElementById('mx-field');return [e.selectionStart,e.selectionEnd,e.value.length]})()" });
    check("cmd+a reaches the field as selectAll (renderer edit command, not the app's menu)",
      selKey.ok?.pressed?.command === "selectAll" && sel.ok?.value?.[0] === 0 && sel.ok?.value?.[1] === sel.ok?.value?.[2] && sel.ok.value[2] > 0,
      JSON.stringify({ pressed: selKey.ok?.pressed || selKey.error, sel: sel.ok?.value }));

    // ---- 2c. 非编辑命令的组合键：投出去、撞上模态、按 pid 收掉 ----------------
    //
    // fixture 的页面把 cmd+g 接住，经 IPC 让主进程开一扇真的 NSAlert
    // （dialog.showMessageBoxSync）。这一档在**自己的** fixture 上确定可复现，不必等
    // 某个第三方应用恰好装着。它测的正是产品这条路的三段：投出去 → 端点 ≤1.5s 不应答
    // → 按 pid 用 AX 认出那扇框（AX 在模态期间照常应答，实测 3–26ms）。
    {
      const noModal = await w({ op: "key", key: "d", modifiers: ["meta"] });
      check("a Cmd combo that opens nothing is dispatched and the endpoint stays alive",
        noModal.ok?.pressed?.endpointAlive === true, JSON.stringify(noModal.ok?.pressed || noModal.error));
      const st = await w({ op: "eval", expression: "document.getElementById('mx-status').textContent" });
      check("...and it really reached the renderer (the page's own cmd+d handler ran)",
        /menu:do-thing/.test(st.ok?.value || ""), JSON.stringify(st.ok?.value ?? st.error));

      const modal = await w({ op: "key", key: "g", modifiers: ["meta"] });
      check("a Cmd combo that opens a native modal comes back as modal_opened, not as a bare timeout",
        /^modal_opened:/.test(modal.error || ""), (modal.error || JSON.stringify(modal.ok)).slice(0, 200));
      check("...and the panel's own text and buttons are in the answer, read over AX",
        /MX MODAL PANEL/.test(modal.error || "") && /MX Cancel/.test(modal.error || "") && /MX OK/.test(modal.error || ""),
        (modal.error || "").slice(0, 300));
      check("...and it says the endpoint is wedged behind the modal run loop, and how to get out",
        /_doModalLoop/.test(modal.error || "") && /desktop_input/.test(modal.error || "") && /dismiss:true/.test(modal.error || ""),
        (modal.error || "").slice(0, 300));
      // 端点此刻真的挂住：不带 dismiss 的下一次调用连 /json 都问不到，而且它必须**快速**
      // 认输（单次 /json 有 1.5s 上限），不是把整条调用挂到 MCP 那一层的 40s。
      const t0 = Date.now();
      const stuck = await w({ op: "eval", expression: "1" });
      const stuckMs = Date.now() - t0;
      check("while it is up, a plain call fails as cdp_connect_failed instead of hanging the tool call",
        /cdp_connect_failed/.test(stuck.error || "") && stuckMs < 20000, `${stuckMs}ms ${(stuck.error || "").slice(0, 120)}`);
      // dismiss:true 走按 pid 的事件记录路径——端点挂住时唯一还通的一条。
      const back = await w({ op: "eval", expression: "document.getElementById('mx-status').textContent", dismiss: true });
      check("dismiss:true clears the panel by pid (never system-wide) and the endpoint comes back",
        back.ok?.unwedged?.modal === true && Number.isInteger(back.ok?.unwedged?.endpointBackMs)
          && /never system-wide/.test(back.ok?.unwedged?.dismissRoute || ""),
        JSON.stringify(back.ok?.unwedged ?? back.error).slice(0, 300));
      check("...and the Escape landed IN the panel: the app reports its cancel button was chosen",
        /modal:closed:1/.test(back.ok?.value || ""), JSON.stringify(back.ok?.value ?? back.error));
      // 同一发键带 dismiss:true：投出去、撞框、当场收掉，一次调用里走完。
      const oneShot = await w({ op: "key", key: "g", modifiers: ["meta"], dismiss: true });
      check("the same combo with dismiss:true opens the panel and clears it in one call",
        oneShot.ok?.pressed?.dismissed === "escape" && oneShot.ok?.pressed?.modalOpened?.modal === true
          && Number.isInteger(oneShot.ok?.pressed?.recoveredMs),
        JSON.stringify(oneShot.ok?.pressed ?? oneShot.error).slice(0, 300));
      times["key(combo→modal→dismiss)"] = oneShot.ok?.pressed?.recoveredMs;
    }

    // ---- 3. target 跟踪：应用自己弹新窗口 ------------------------------------
    const boundId = (await w({ op: "read", maxElements: 3, maxText: 0 })).ok?.target;
    check("a read binds this pid to a page target", !!boundId, boundId);
    await w({ op: "eval", expression: "(()=>{const c=document.getElementById('mx-provoke'); if(!c.checked)c.click(); return c.checked})()" });
    // fixture 每 3 秒弹一扇新窗口；等到 /json/list 里真的多出一张再断言
    let tg = null;
    for (let i = 0; i < 20; i++) {
      await sleep(700);
      tg = (await w({ op: "targets" })).ok;
      if ((tg?.targets || []).filter((t) => t.type === "page").length > 1) break;
    }
    const pages = (tg?.targets || []).filter((t) => t.type === "page");
    if (pages.length < 2) {
      skipHid("target tracking — the fixture's provoke switch never produced a second window");
    } else {
      check("op targets marks which page this pid is bound to",
        tg.targets.find((t) => t.bound)?.id === boundId, JSON.stringify(tg.targets.map((t) => [t.title, t.bound])));
      const rd = await w({ op: "read", maxElements: 5, maxText: 0 });
      // 缺陷 4 的复现：改之前这里是 0 个元素，而且一个字都不说
      check("a window the app opened by itself does NOT steal the target",
        !rd.error && rd.ok.target === boundId && rd.ok.elements.length > 0,
        rd.error || JSON.stringify({ target: rd.ok?.target, n: rd.ok?.elements?.length }));
      check("...and the result says so out loud (followedTarget + targets:N + note)",
        rd.ok?.followedTarget === true && rd.ok?.targets >= 2 && /another window/.test(rd.ok?.note || ""),
        JSON.stringify({ f: rd.ok?.followedTarget, n: rd.ok?.targets, note: rd.ok?.note }));
      const before = await count();
      const ck = await w({ op: "click", selector: "#mx-button" });
      await sleep(400);
      check("clicking by selector still lands on the bound page while popups come and go",
        !ck.error && (await count()) === before + 1, ck.error || `count ${before} -> ${await count()}`);
      const dr2 = await w({ op: "drag", selector: "#mx-dragsrc", toSelector: "#mx-droptarget" });
      await sleep(300);
      check("drag survives the popups too", !dr2.error && (await status()) === "status: drop:ok",
        dr2.error || await status());

      // 绑到一扇会自己关掉的弹窗上，然后看默认调用怎么说：必须是 target_changed + 候选，
      // 不能是「静默换一张页面接着干」。
      const pop = pages.find((t) => /MX Popup/.test(t.title || ""));
      if (pop) {
        const b = await w({ op: "read", target: pop.id, maxElements: 2, maxText: 0 });
        check("passing `target` rebinds to that page", b.ok?.target === pop.id && b.ok?.reboundTo === pop.id,
          JSON.stringify(b.ok || b.error).slice(0, 200));
        let gone = null;
        for (let i = 0; i < 12; i++) {   // fixture 2 秒后关掉它
          await sleep(500);
          gone = await w({ op: "read", maxElements: 2, maxText: 0 });
          if (gone.error) break;
        }
        check("when the bound page is gone the call is REFUSED, not silently moved",
          /^target_changed:/.test(gone?.error || ""), (gone?.error || JSON.stringify(gone?.ok)).slice(0, 200));
        check("...and the refusal lists the candidates to choose from",
          /MX Web/.test(gone?.error || "") && /Nothing was done/.test(gone?.error || ""), (gone?.error || "").slice(0, 300));
        const back = await w({ op: "read", target: "MX Web", maxElements: 2, maxText: 0 });
        check("a title substring rebinds to the main page", back.ok?.targetTitle === "MX Web",
          JSON.stringify(back.ok || back.error).slice(0, 200));
      }
      const badTarget = await w({ op: "read", target: "no-such-page-anywhere" });
      check("an unmatched `target` lists what there is instead of guessing",
        /^no_match:.*page target/s.test(badTarget.error || ""), (badTarget.error || "").slice(0, 200));
    }
    await w({ op: "eval", expression: "(()=>{const c=document.getElementById('mx-provoke'); if(c.checked)c.click(); return c.checked})()" });
    await sleep(600);

    // ---- 3b. 删除类确认闸走到 CDP 通道上（审计 A-7）---------------------------
    // 改之前：`destructiveIntent` 的 "click" 分支要一个 AX 元素才能读标签，而 CDP 通道
    // 根本没有 AX 元素，于是恒为 nil——经 CDP 点一个写着「删除」的按钮不弹确认，经 AX 点
    // 同一个按钮弹。现在标签由页面读出来（可见文本 / aria-label / title / value），随
    // cdp_port 一起送过去，helper 用**同一份词表、同一道闸**判。
    // 这个客户端的确认答案固定是「拒绝」，所以断言两半：回的是 destructive_declined，
    // 以及页面状态**没有变**——只看错误文案不看副作用等于没验「什么都没做」。
    {
      await w({ op: "eval", expression: "document.getElementById('mx-status').textContent='status: ready'; 1" });
      const safe = await w({ op: "click", selector: "#mx-safe-btn" });
      await sleep(250);
      check(
        "对照：不命中词表的按钮照点不误（闸是窄的，不是一律拦）",
        !safe.error && (await status()) === "status: safe:clicked",
        safe.error || await status()
      );

      for (const [label, sel, mark] of [
        ["中文「删除」按钮（字在按钮里的 <span> 上，不在 aria-label 上）", "#mx-delete-btn", "deleted:zh"],
        ["英文 Delete 链接", "#mx-delete-link", "deleted:en"],
      ]) {
        await w({ op: "eval", expression: "document.getElementById('mx-status').textContent='status: ready'; 1" });
        const got = await w({ op: "click", selector: sel });
        await sleep(300);
        const st = await status();
        check(
          `CDP 点${label}：走确认闸，deny 之下回 destructive_declined`,
          /destructive_declined/.test(got.error || ""),
          (got.error || JSON.stringify(got.ok)).slice(0, 200)
        );
        check(
          `…而且 DOM 没有变（status 不是 ${mark}）`,
          st === "status: ready" && !st.includes(mark), st
        );
      }
      // method:"dom" 绕过的是鼠标事件，不是闸门。
      const domClick = await w({ op: "click", selector: "#mx-delete-btn", method: "dom" });
      check(
        "method:\"dom\" 的点击同样过闸（它绕的是事件，不是闸）",
        /destructive_declined/.test(domClick.error || ""),
        (domClick.error || JSON.stringify(domClick.ok)).slice(0, 200)
      );
      await w({ op: "eval", expression: "document.getElementById('mx-status').textContent='status: ready'; 1" });
    }

    // ---- 4. 闸门端到端（审计 A-1）--------------------------------------------
    // 改之前 cdp_port 的 currentCommand 是 "cdp_port"，既不在 MUTATING 也不在
    // INPUT_INJECTION 里，于是这条通道上的 type/key/eval 绕开了接管、别家托管、终端档
    // 四道闸。现在 op 按实质归档；这一段是那条修复的断言。
    const held = await c.toolErr("desktop_session", { op: "hold", pid: fpid });
    if (held.error) {
      skipHid(`gate end-to-end — could not take custody of the fixture: ${held.error.slice(0, 160)}`);
    } else {
      const tookOver = await setLockMode(c, fpid, "take_over");
      if (!tookOver) {
        skipHid("gate end-to-end — the takeover seam did not flip the lock to user mode");
      } else {
        for (const [label, a] of [
          ["click", { op: "click", selector: "#mx-button" }],
          ["type", { op: "type", selector: "#mx-field", text: "should-not-land" }],
          ["key", { op: "key", key: "Enter" }],
          ["eval", { op: "eval", expression: "1+1" }],
          ["drag", { op: "drag", selector: "#mx-dragsrc", toSelector: "#mx-droptarget" }],
        ]) {
          const got = await w(a);
          check(`desktop_web ${label} is refused while the user has taken over`,
            /takeover_by_user/.test(got.error || ""), (got.error || JSON.stringify(got.ok)).slice(0, 160));
        }
        // 读要照常：接管是「别再动我的应用」，不是「不许看」。
        const rdOk = await w({ op: "read", maxElements: 3, maxText: 0 });
        check("...but read still works during takeover (looking is never blocked)",
          !rdOk.error && rdOk.ok.elements.length > 0, rdOk.error);
        const tgOk = await w({ op: "targets" });
        check("...and so does targets", !tgOk.error, tgOk.error);
        const wtOk = await w({ op: "wait", selector: "#mx-button", timeout: 1500 });
        check("...and so does wait (it is a read: no caller JS goes into the page)",
          wtOk.ok?.matched === true, wtOk.error || JSON.stringify(wtOk.ok));
        // 证明 eval 归成写操作是对的，而不是「顺手严一点」：它能干 type 干的事。
        check("eval is gated as a write for a reason: it can do everything type can",
          /takeover_by_user/.test((await w({ op: "eval", expression: "document.getElementById('mx-field').value='x'" })).error || ""));
        await setLockMode(c, fpid, "give_back");
        const after = await w({ op: "click", selector: "#mx-button" });
        check("after 交还, writes go through again", !after.error, after.error);
      }
      await c.toolErr("desktop_session", { op: "release", pid: fpid });
      await sleep(400);
    }
    // 别家托管：另一个会话（另一个 helper）把这个应用握住，我们这边的写就该被拒。
    const other = startClient({ AGENT_ON_MAC_SESSION: `web-other-${process.pid}` });
    try {
      await other.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "other", version: "0" } });
      const oHold = await other.toolErr("desktop_session", { op: "hold", pid: fpid });
      if (oHold.error) {
        skipHid(`gate end-to-end (other agent) — the second session could not take custody: ${oHold.error.slice(0, 160)}`);
      } else {
        await sleep(1800);   // 让托管状态传到我们这个 helper 的视野里
        const mine = await w({ op: "type", selector: "#mx-field", text: "nope" });
        check("desktop_web writes are refused while ANOTHER agent holds the app",
          /custody_conflict|held by/i.test(mine.error || ""), (mine.error || JSON.stringify(mine.ok)).slice(0, 200));
        const mineRead = await w({ op: "read", maxElements: 3, maxText: 0 });
        check("...but reading someone else's app is still allowed", !mineRead.error, mineRead.error);
        await other.toolErr("desktop_session", { op: "release", pid: fpid });
        await sleep(1200);
      }
    } finally {
      other.kill();
    }

    // ---- 5. 端口活过 helper 重启 --------------------------------------------
    //
    // 端口原来只记在 helper 的内存字典里：helper 一重启，那些还活着的、由上一个 helper
    // 拉起的带端口进程就再也查不到端口，desktop_web 一律 cdp_unavailable。不落盘也能修
    // ——端口是**启动参数**，它就写在那个进程自己的 argv 里（`sysctl KERN_PROCARGS2`，
    // 和 `ps ww -o args=` 同一份数据，对同用户可读）。顺带否掉「落盘会新增暴露面」这个
    // 顾虑：argv 本来就可见。
    {
      const hp = helperPidOf(c);
      check("能问出本客户端底下那个 helper 的 pid（重启用例的前提）", !!hp, String(hp));
      if (hp) {
        try { process.kill(hp, "SIGKILL"); } catch {}
        await sleep(1500);
        const after = await w({ op: "eval", expression: "1+1" });
        check("helper 重启之后 desktop_web 对同一个 pid 仍然可用（端口从 argv 恢复）",
          after.ok?.value === 2 && after.ok?.port === port, JSON.stringify(after.ok ?? after.error).slice(0, 240));
        check("...而且返回体说明端口是从 argv 恢复的，不是这个 helper 记下来的",
          after.ok?.portSource === "argv", JSON.stringify({ portSource: after.ok?.portSource }));
      }
    }


  } finally {
    try { process.kill(fpid, "SIGTERM"); } catch {}
    await sleep(600);
  }
}

async function finish() {
  try {
    await fixturePhase();
  } catch (e) {
    console.log("!! fixture phase threw: " + String(e.stack || e).slice(0, 400));
    check("the fixture phase runs to the end", false, String(e.message || e).slice(0, 200));
  }
  c.kill();
  console.log(`\n${failures()} failure(s), ${skips()} skipped`);
  process.exit(failures() > 0 ? 1 : 0);
}

// ---- candidates: Chromium-based bundles that are not running right now ----
function chromiumKind(app) {
  const fw = join(app, "Contents/Frameworks");
  if (existsSync(join(fw, "Electron Framework.framework"))) return "electron";
  if (existsSync(join(fw, "Chromium Embedded Framework.framework"))) return "cef";
  return null;
}
function bundleSize(app) {
  try {
    return Number(execSync(`du -sk "${app}"`).toString().split("\t")[0]);
  } catch {
    return Infinity;
  }
}
const running = new Set((await c.tool("desktop_app", { op: "list" })).apps.map((a) => a.bundleId));
const bundleIdOf = (app) => {
  try {
    return execSync(`defaults read "${join(app, "Contents/Info.plist")}" CFBundleIdentifier`).toString().trim();
  } catch {
    return "";
  }
};
let candidates = [];
for (const dir of ["/Applications", join(process.env.HOME || "", "Applications")]) {
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".app")) continue;
    const app = join(dir, f);
    if (!chromiumKind(app)) continue;
    if (running.has(bundleIdOf(app))) continue; // the user's — leave it alone
    // any process running out of this bundle (a helper, an agent) means the app is in use too
    try { execSync(`pgrep -f "${app}/Contents/MacOS/" >/dev/null`); continue; } catch {}
    candidates.push(app);
  }
}
if (process.env.AOM_WEB_APP) {
  candidates = candidates.filter((a) => a.endsWith(`/${process.env.AOM_WEB_APP}.app`));
}
candidates.sort((a, b) => bundleSize(a) - bundleSize(b));
console.log(`candidates (Electron/CEF, not running): ${candidates.map((a) => a.split("/").pop()).join(", ") || "none"}`);
if (!candidates.length) {
  skipHid("desktop_web end-to-end — no Electron/CEF app installed that is not already running");
  await finish();
}

// ---- negative: a native app has no channel ----
const nat = await c.toolErr("desktop_web", { app: "Finder", op: "targets" });
check("desktop_web on a non-Chromium app is cdp_unavailable", /^cdp_unavailable:/.test(nat.error || ""), nat.error);

// ---- open one with cdp, under a foreground sampler ----
const frontBefore = execSync(
  `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`
).toString().trim();
// 固定跑 20s，最后等它自己收尾：samples= 那行只有跑完才打印，杀掉就没有样本数
const SAMPLER_S = 20;
const sampler = spawn(SAMPLER, [String(SAMPLER_S)], { stdio: ["ignore", "pipe", "inherit"] });
let samplerOut = "";
sampler.stdout.on("data", (d) => (samplerOut += d));
const samplerDone = new Promise((r) => sampler.on("exit", r));
await sleep(300);

async function timed(label, fn) {
  const t0 = Date.now();
  const r = await fn();
  times[label] = Date.now() - t0;
  return r;
}

let opened = null, name = null, pid = null;
for (const app of candidates.slice(0, 3)) {
  name = app.split("/").pop().replace(/\.app$/, "");
  const r = await timed("open", () => c.toolErr("desktop_app", { op: "open", app: name }));
  if (r.error) { console.log(`  ${name}: open failed — ${r.error.slice(0, 160)}`); continue; }
  pid = r.ok.app?.pid;
  if (r.ok.alreadyRunning) {
    // open resolved to something already running (an accessory of the same name, say) —
    // not ours, so it is neither used nor quit.
    //
    // 断言的是「已经在跑的应用**总会**就 cdp 说一句话」，不是「它是 Chromium」：
    // 这条路上撞到过的实际样本是 FigmaAgent——bundle 里根本没有 Frameworks 目录，
    // helper 如实报 chromium:false。把「候选是 Electron」当前提写进断言，红的是这个
    // 前提，不是产品。所以只看两件事：unavailable 的理由是不是 already_running，
    // chromium 这个字段在不在（是布尔就行，真假都对）。
    console.log(`  ${name}: resolved to a running process (${r.ok.app?.name} pid ${pid}, ` +
      `chromium=${r.ok.cdp?.chromium}) — skipped`);
    check(`${name}: an app that was already running still answers about cdp`,
      r.ok.cdp?.unavailable === "already_running" && typeof r.ok.cdp?.chromium === "boolean",
      JSON.stringify(r.ok.cdp ?? r.ok).slice(0, 300));
    pid = null;
    continue;
  }
  if (r.ok.cdp?.port) { opened = r.ok; break; }
  // launched but no port (fuse / argv filter): the honest answer, and the app still runs — quit it
  // (it is ours: alreadyRunning is false), try the next
  console.log(`  ${name}: ${r.ok.cdp?.unavailable || "no cdp field: " + JSON.stringify(r.ok)}`);
  check(`${name}: an app without a port says cdp_unavailable, not nothing`, /cdp_unavailable/.test(r.ok.cdp?.unavailable || ""));
  if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} await sleep(1500); }
  opened = null;
}
if (!opened) {
  skipHid("desktop_web end-to-end — none of the candidates opened a DevTools port");
  sampler.kill();
  await finish();
}
console.log(`using ${name} (pid ${pid}), cdp port ${opened.cdp.port}, ready in ${opened.cdp.readyMs}ms; open took ${times.open}ms`);
check("open reports cdp:{port}", Number.isInteger(opened.cdp.port));
// FrontGuard's third boundary: a person who just touched the keyboard/mouse is never fought
// for the front — the launch activation is left standing and the note says so. That is the
// product working as designed on an attended machine, not a defect; report it, don't fail it.
const userAtKeyboard = /hardware input .* left it/.test(opened.focusNote || "");
if (opened.tookForeground && userAtKeyboard) {
  skipHid(`open: the guard left ${name} in front because a person was at the keyboard — ${opened.focusNote}`);
} else {
  check("open is not a foreground grab, or the guard gave it back", !opened.tookForeground || opened.focusRestored === true, opened.focusNote);
}
check("desktop_app{list} marks the process with cdpPort",
  (await c.tool("desktop_app", { op: "list" })).apps.some((a) => a.pid === pid && a.cdpPort === opened.cdp.port));

const A = { pid };
try {
  const targets = await timed("targets", () => c.tool("desktop_web", { ...A, op: "targets" }));
  check("targets lists at least one page", targets.targets.some((t) => t.type === "page"), JSON.stringify(targets.targets).slice(0, 200));
  check("targets is marked _fromApp", (targets._fromApp || []).includes("targets"));

  // the page may still be booting its UI; wait for a body
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await c.toolErr("desktop_web", { ...A, op: "eval", expression: "!!document.body" });
    if (r.ok?.value === true) break;
    await sleep(250);
  }
  const ev = await timed("eval", () => c.tool("desktop_web", { ...A, op: "eval", expression: "document.title.length >= 0" }));
  check("eval returns a value by value", ev.value === true && (ev._fromApp || []).includes("value"), JSON.stringify(ev));
  const bad = await c.toolErr("desktop_web", { ...A, op: "eval", expression: "nope.nope" });
  check("a page exception is eval_exception, not a hang", /^eval_exception:/.test(bad.error || ""), bad.error);

  // plant the probe: nothing of the app's is touched, and it is removed at the end
  await c.tool("desktop_web", { ...A, op: "eval", expression: `(() => {
    const h = document.createElement("div"); h.id = "aom-probe";
    h.style.cssText = "position:fixed;left:8px;top:8px;z-index:2147483647;background:#fff;padding:6px;border:1px solid #888";
    h.innerHTML = '<button id="aom-probe-btn" type="button">aom probe button</button><input id="aom-probe-in" placeholder="aom probe input">';
    document.body.appendChild(h);
    window.__aomProbe = { clicks: 0, keys: [], trusted: null };
    h.querySelector("button").addEventListener("click", (e) => { window.__aomProbe.clicks++; window.__aomProbe.trusted = e.isTrusted; });
    // keys are recorded at document level (capture) so the record does not depend on where the
    // app's own focus logic put the caret a moment later — what is asserted is delivery to the page
    document.addEventListener("keydown", (e) => window.__aomProbe.keys.push(e.key + "/" + e.code + "/" + e.keyCode + "@" + (document.activeElement?.id || document.activeElement?.tagName)), true);
    return true; })()` });

  const read = await timed("read", () => c.tool("desktop_web", { ...A, op: "read", container: "#aom-probe", maxText: 0 }));
  const btn = read.elements.find((e) => e.name === "aom probe button");
  const inp = read.elements.find((e) => e.name === "aom probe input");
  check("read lists the probe button and input with refs", !!btn?.ref && !!inp?.ref, JSON.stringify(read.elements));
  check("read rows are role + name + box, nothing else", btn && btn.role === "button" && ["ref", "role", "name", "x", "y", "w", "h"].every((k) => k in btn), JSON.stringify(btn));
  check("read is marked _fromApp (elements)", (read._fromApp || []).includes("elements"));
  const full = await timed("read(full page)", () => c.tool("desktop_web", { ...A, op: "read" }));
  check("a full read has a viewport and a text field", Array.isArray(full.viewport) && typeof full.text === "string", `${full.elements.length} elements, ${full.text?.length} chars`);
  check("refs are stable across reads", full.elements.find((e) => e.name === "aom probe button")?.ref === btn.ref);

  const clk = await timed("click", () => c.tool("desktop_web", { ...A, op: "click", ref: btn.ref }));
  const probe = async () => (await c.tool("desktop_web", { ...A, op: "eval", expression: "window.__aomProbe" })).value;
  let p = await probe();
  check("click by ref lands as a TRUSTED mouse click on the button", p.clicks === 1 && p.trusted === true, JSON.stringify({ clk, p }));
  await c.tool("desktop_web", { ...A, op: "click", selector: "#aom-probe-btn", method: "dom" });
  p = await probe();
  check("click by selector with method:dom also lands (untrusted, as documented)", p.clicks === 2 && p.trusted === false, JSON.stringify(p));

  const typed = await timed("type", () => c.tool("desktop_web", { ...A, op: "type", ref: inp.ref, text: "héllo 世界" }));
  let v = (await c.tool("desktop_web", { ...A, op: "eval", expression: "document.getElementById('aom-probe-in').value" })).value;
  check("type by ref focuses the field and inserts the text (insertText)", v === "héllo 世界", JSON.stringify({ typed, v }));
  await c.tool("desktop_web", { ...A, op: "type", ref: inp.ref, text: "ab", clear: true, perKey: true });
  v = (await c.tool("desktop_web", { ...A, op: "eval", expression: "document.getElementById('aom-probe-in').value" })).value;
  check("clear:true + perKey replaces the value one key at a time", v === "ab", v);
  p = await probe();
  const has = (keys, k) => keys.some((x) => x.startsWith(k + "@"));
  check("perKey typing raises keydown with key/code/keyCode", has(p.keys, "a/KeyA/65") && has(p.keys, "b/KeyB/66"), JSON.stringify(p.keys));

  const key = await timed("key", () => c.tool("desktop_web", { ...A, op: "key", key: "Escape" }));
  p = await probe();
  check("key Escape arrives with key, code AND keyCode 27", has(p.keys, "Escape/Escape/27"), JSON.stringify({ key, keys: p.keys }));
  await c.tool("desktop_web", { ...A, op: "key", key: "a", modifiers: ["shift"] });
  p = await probe();
  check("a shift combo is delivered as a keydown", has([p.keys.at(-1) || ""], "A/KeyA/65"), JSON.stringify(p.keys.slice(-2)));
  // 量出来的根因（2026-09-05，Obsidian 1.13.7 的主线程栈）：裸的 meta+a 走 AppKit 的菜单
  // 快捷键匹配，命中的菜单项开了一个 NSAlert，模态 run loop 占住主线程，主线程上的
  // DevTools 端点跟着不答。所以现在分两半：编辑命令走 `commands`（不经菜单），别的照拒。
  const editCombo = await c.toolErr("desktop_web", { ...A, op: "key", key: "a", modifiers: ["meta"] });
  check("cmd+a goes through as a renderer edit command, not through the app's menu",
    editCombo.ok?.pressed?.command === "selectAll", editCombo.error || JSON.stringify(editCombo.ok));
  check("...and the endpoint is still alive afterwards", (await c.tool("desktop_web", { ...A, op: "eval", expression: "1+1" })).value === 2);
  // 非编辑命令的组合键**投出去**（原来是一律拒发）。在一个运行时挑出来的第三方应用上，
  // 这一发可能什么都不发生，也可能撞上一扇模态框——两条分支都是产品要答对的，所以两条
  // 都断言，而不是挑一个「大概不会弹框」的键来回避问题。
  const combo = await c.toolErr("desktop_web", { ...A, op: "key", key: "p", modifiers: ["meta"] });
  const wedgedHere = /^modal_opened:/.test(combo.error || "");
  check("a Cmd/Ctrl combo that is not an edit command is DISPATCHED, not refused up front",
    !/^key_refused:/.test(combo.error || ""), (combo.error || JSON.stringify(combo.ok?.pressed)).slice(0, 200));
  if (wedgedHere) {
    check("...and when it opens a modal panel the answer names the panel, its buttons and the way out",
      /buttons:/.test(combo.error) && /desktop_input/.test(combo.error) && /_doModalLoop/.test(combo.error),
      combo.error.slice(0, 300));
    // 端点此刻是挂住的：下一次调用连 /json 都问不到。dismiss:true 走的正是那条按 pid 的
    // 事件记录路径，也就是端点挂住时唯一还通的一条。
    const back = await c.toolErr("desktop_web", { ...A, op: "eval", expression: "2+2", dismiss: true });
    check("...and dismiss:true on the NEXT call clears the panel by pid and the endpoint comes back",
      back.ok?.value === 4 && back.ok?.unwedged?.modal === true && Number.isInteger(back.ok?.unwedged?.endpointBackMs),
      JSON.stringify(back.ok?.unwedged ?? back.error).slice(0, 300));
  } else {
    check("...and the endpoint is still answering after it", (await c.tool("desktop_web", { ...A, op: "eval", expression: "2+2" })).value === 4);
    check("...and the result says the endpoint stayed alive, with how long the round trip took",
      combo.ok?.pressed?.endpointAlive === true && Number.isInteger(combo.ok?.pressed?.ms),
      JSON.stringify(combo.ok?.pressed));
  }
  const unk = await c.toolErr("desktop_web", { ...A, op: "key", key: "Bogus" });
  check("an unknown key name is refused up front", /unknown key/.test(unk.error || ""), unk.error);

  const stale = await c.toolErr("desktop_web", { ...A, op: "click", ref: "ref_99999" });
  check("a ref never issued is stale_ref", /^stale_ref:/.test(stale.error || ""), stale.error);

  const shot = await timed("screenshot", () => c.tool("desktop_web", { ...A, op: "screenshot" }));
  check("screenshot writes a PNG file and reports its size", existsSync(shot.path) && shot.bytes > 1000 && shot.width > 0, JSON.stringify(shot));
  try { execSync(`rm -f "${shot.path}"`); } catch {}

  await c.tool("desktop_web", { ...A, op: "eval", expression: "document.getElementById('aom-probe').remove(); delete window.__aomProbe; true" });
} finally {
  await sleep(500);
  // the app is ours (agent-opened); TERM is the graceful quit. Quit BEFORE the sampler ends,
  // so the exit is inside the watched window too.
  try { process.kill(pid, "SIGTERM"); } catch {}
  await samplerDone;
}

// ---- foreground: what the 100ms sampler saw ----
const lines = samplerOut.split("\n").filter((l) => /front=/.test(l) && !/^samples=/.test(l));
const flips = lines.slice(1); // first line is the baseline
const samples = (samplerOut.match(/samples=(\d+)/) || [])[1] || "?";
console.log(`sampler: ${samples} samples, ${flips.length} transition(s); baseline front=${frontBefore}`);
for (const l of flips) console.log("  " + l);
// 断言的是「被测应用没有出现在前台样本里」——那才是这条通道 + FrontGuard 负责的事。
// 用户自己切应用、或另一个并行的测试在动前台，都会以别的名字出现在这里：报出来，不算红。
if (userAtKeyboard) {
  skipHid(`foreground sampler assertion — a person was using the machine during the run (${flips.length} transitions, theirs and the guard's boundary)`);
} else {
  check(`the 100ms foreground sampler never caught ${name} in front (launch self-activation included)`,
    !flips.some((l) => l.includes(`front=${name}`)), flips.join(" | ") || "no transitions at all");
}
console.log("step timings (ms):", JSON.stringify(times));

await finish();
