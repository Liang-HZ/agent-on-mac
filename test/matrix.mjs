// 「各技术栈 × 各交互类型」矩阵：对每个栈的 fixture 跑同一张表，每格记下走的通道、
// 耗时、成不成、**前台有没有翻转**（1ms 采样器旁观全程，记翻到了哪个应用、翻几次、
// 最长停留多久、用户的 Space 有没有被切走）、**光标动没动**。
//
// 规矩（和 FIELD-TEST / STACKS 一样）：
//   * 断言一律回读应用自己写出来的 status/count 文本，不看截图。
//   * 任何一格都不 activate 应用。唯一的前台翻转来源是 fixture 自己抢（"MX Provoke"），
//     那一格测的就是守卫还不还得回来。
//   * 已在跑的第三方应用只读：read_window / query / 截图，不点不打字。
//   * 自己拉起的进程按 pid 收掉，不按名字 pkill——名字会误伤别的会话。
//
// 输出：test/results/matrix-<date>.json（原始数据）+ 终端上的一张表。
// docs/MATRIX.md 由 `node test/matrix.mjs --md` 就着最新一份 JSON 生成。
import { spawn, execSync, execFileSync } from "node:child_process";
import { existsSync, statSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { startClient, sleep, ROOT, machineIdle, humanIdleSeconds, userIdleSeconds } from "./lib/client.mjs";
import { killPid, reapOrphans } from "./lib/procs.mjs";

const RESULTS = join(ROOT, "test", "results");
mkdirSync(RESULTS, { recursive: true });

// ── 采样器：整轮跑一根，事后按时间戳把变化归到某一格 ──────────────────────────
const SAMPLER = join(ROOT, "bin", "aom-mx-sampler");
const SAMPLER_SRC = join(ROOT, "test/fixture/mxsampler.swift");
if (!existsSync(SAMPLER) || statSync(SAMPLER).mtimeMs < statSync(SAMPLER_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${SAMPLER}" "${SAMPLER_SRC}"`, {
    stdio: "inherit",
  });
}

class Sampler {
  constructor() {
    this.events = [];
    this.proc = spawn(SAMPLER, ["3600"], { stdio: ["ignore", "pipe", "inherit"] });
    // 没有 'error' 监听器的话，spawn 失败（二进制没建成、权限不对）在 Node 里是一个
    // **未捕获异常**，整个进程当场死掉——套件报出来是「node 崩了」，看不出是采样器没起来。
    // 三处 spawn 都补上。这是照 Node 的 'error' 事件语义补的防护，不是对某次崩溃的归因：
    // `./scripts/test.sh --bg` 里那次崩溃这一轮没有复现，原因仍未查清。
    this.proc.on("error", (e) => {
      console.log(`!! 前台采样器起不来：${String(e.message || e)}——这一轮的前台数据不可信`);
      this.broken = String(e.message || e);
    });
    this.buf = "";
    this.proc.stdout.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        const p = line.split(/\s+/);
        if (p[0] === "F") this.events.push({ k: "F", t: Number(p[1]), pid: Number(p[2]), name: p.slice(3).join(" ") });
        else if (p[0] === "S") this.events.push({ k: "S", t: Number(p[1]), space: p[2] });
        else if (p[0] === "C") this.events.push({ k: "C", t: Number(p[1]) });
        // 采样器 1ms 一采，光标一直在动的话事件是按千/秒长的。整套跑几十分钟时这个
        // 数组会一直涨；window() 只看最近的那一段，所以留最近 20 万条就够。
        if (this.events.length > 200_000) this.events.splice(0, 50_000);
        else if (p[0] === "START") {
          this.baselinePid = Number(p[1 + 1 - 1 + 1] ?? 0); // START <ms> <pid> <name> …
          this.baselinePid = Number(p[2]);
          this.baselineName = p[3];
        }
      }
    });
  }
  /// 一格期间的前台情况。**「离开了多久」和「翻了几次」是两件事**：挑衅打开之后
  /// 应用可能在这一格开始之前就已经占着前台不放，于是整格一次翻转都没有——第一版
  /// 只数 F 事件，把那种情况报成了「前台零翻转」，正好把最该报的那格报成了最干净的。
  /// 所以这里先重建时间线，再算这一格里**有多少毫秒前台不是基线那个应用**。
  window(t0, t1) {
    const evs = this.events.filter((e) => e.t >= t0 - 5 && e.t <= t1 + 250);
    const flips = evs.filter((e) => e.k === "F");
    const spaces = evs.filter((e) => e.k === "S");
    const cursor = evs.filter((e) => e.k === "C");
    // 这一格开始时前台是谁：最后一条早于 t0 的 F 事件，没有就是基线
    const before = this.events.filter((e) => e.k === "F" && e.t < t0);
    let cur = before.length ? before[before.length - 1] : { pid: this.baselinePid, name: this.baselineName };
    let t = t0, awayMs = 0, longest = 0, run = 0;
    const away = () => cur.pid !== this.baselinePid;
    for (const f of flips) {
      const dt = f.t - t;
      if (away()) { awayMs += dt; run += dt; longest = Math.max(longest, run); } else run = 0;
      cur = f; t = f.t;
    }
    const dt = Math.max(0, t1 - t);
    if (away()) { awayMs += dt; run += dt; longest = Math.max(longest, run); }
    const names = [...new Set([...(away() ? [cur.name] : []), ...flips.filter((f) => f.pid !== this.baselinePid).map((f) => f.name)])];
    return {
      flips: flips.length,
      frontAtStart: before.length ? before[before.length - 1].name : this.baselineName,
      awayFromBaselineMs: awayMs,
      longestAwayMs: longest,
      flipTo: names,
      spaceChanges: spaces.length,
      cursorMoved: cursor.length > 0,
      cursorSamples: cursor.length,
    };
  }
  stop() {
    try { this.proc.kill("SIGTERM"); } catch {}
  }
}

// ── 一格 ────────────────────────────────────────────────────────────────────
function makeRunner(sampler, cells) {
  return async function cell(row, fn) {
    const t0 = Date.now();
    let out;
    try {
      out = await fn();
    } catch (e) {
      out = { ok: false, channel: "throw", detail: String(e.message || e).slice(0, 220) };
    }
    const t1 = Date.now();
    // 采样器是另一个进程，最后几毫秒的行可能还没到；给它一拍。
    await sleep(60);
    cells[row] = { ...out, ms: t1 - t0, front: sampler.window(t0, t1) };
    const f = cells[row].front;
    console.log(
      `  ${cells[row].ok ? "ok  " : "MISS"} ${row.padEnd(18)} ${String(cells[row].ms).padStart(6)}ms` +
        ` ${String(cells[row].channel).padEnd(14)}` +
        ` front:${f.flips}翻/${f.awayFromBaselineMs}ms离开${f.flipTo.length ? "→" + f.flipTo.join("/") : ""}` +
        ` cursor:${f.cursorMoved ? "MOVED" : "-"}` +
        (cells[row].detail ? `  ${String(cells[row].detail).slice(0, 90)}` : "")
    );
    return cells[row];
  };
}

// ── AX 通道的驱动 ───────────────────────────────────────────────────────────
// 每个栈的树长得不一样，差异全部收在 opts 里，行为一条都不变。
function axDriver(c, target, opts = {}) {
  const T = target;
  const q = (args) => c.tool("desktop_query", { ...T, ...args });
  const qe = (args) => c.toolErr("desktop_query", { ...T, ...args });

  /// 预算给得大，是**实测逼出来的**：AppKit 的 NSTableView 只为可见行建 row view，
  /// 滚到第 49 行之后树里凭空多出几十个节点，默认的 200 节点 / 40 条 loose text 一下子
  /// 就被行标签挤满——`status:` 那行读不到了，标签页、拖拽区、模态按钮也全落到预算外，
  /// 于是滚动之后的每一格都红在「树里没有 X」。那不是这些格走不通，是读得不够。
  const BUDGET = { max: 2000, max_texts: 300 };
  /// 先读焦点窗口，读不到再读**整个应用**。挑衅那两轮里 fixture 每 3 秒弹一扇新窗口，
  /// 那扇窗口一出来就是焦点窗口，默认镜头下整棵主窗树凭空消失——实测报出来是
  /// 「树里没有 MX Button」，看起来像产品不认这个控件，其实是镜头对着别处。
  async function find(text, { actionable } = {}) {
    const base = { filter: { text, ...(actionable === false ? { actionable: false } : {}) }, fields: "frames", ...BUDGET };
    let r = await q(base);
    if (!(r.nodes || []).length) r = await q({ ...base, scope: "app" });
    return (r.nodes || [])[0];
  }
  async function findAny(text) {
    return (await find(text)) || (await find(text, { actionable: false }));
  }
  /// 回读不能只看 loose text。WebKit 壳（Tauri、浏览器里的网页）把静态文本折叠成
  /// 最近那个可操作祖先的 label，`texts` 里一个字都没有——第一版只看 texts，于是
  /// Tauri 整栏被记成「点了没反应」，实际是**读的地方不对**。
  function pool(r) {
    const out = [...(r.texts || [])];
    for (const n of r.nodes || []) for (const k of ["text", "label", "name", "value"]) {
      if (typeof n[k] === "string") out.push(n[k]);
    }
    return out;
  }
  function pick(list, prefix) {
    for (const t of list) {
      const i = t.indexOf(prefix);
      if (i >= 0) return t.slice(i + prefix.length).split("\n")[0].trim();
    }
    return null;
  }
  async function readField(prefix) {
    let v = pick(pool(await q(BUDGET)), prefix);
    if (v === null) v = pick(pool(await q({ ...BUDGET, scope: "app" })), prefix);
    return v;
  }
  async function status() {
    const v = await readField("status: ");
    return v === null ? "<none>" : v;
  }
  async function count() {
    const v = await readField("count: ");
    return v === null ? NaN : Number(v);
  }
  async function waitStatus(expect, ms = 4000) {
    const deadline = Date.now() + ms;
    let last = "";
    while (Date.now() < deadline) {
      last = await status();
      if (typeof expect === "function" ? expect(last) : last === expect) return last;
      await sleep(120);
    }
    return last;
  }
  const okc = (ok, channel, detail) => ({ ok, channel, detail });

  return {
    status,
    count,
    waitStatus,
    find,
    findAny,
    read_window: async () => {
      const r = await c.toolErr("desktop_read_window", { ...T, max_nodes: 2000, timeout_ms: 30000 });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const n = r.ok.stats?.emitted ?? 0;
      return okc(n > 0, "ax", `${n} 节点，complete=${r.ok.stats?.complete}`);
    },
    query: async () => {
      const r = await qe({ filter: { roles: ["AXButton"] }, ...BUDGET });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      return okc((r.ok.nodes || []).length > 0, "ax", `${(r.ok.nodes || []).length} 个 AXButton`);
    },
    selector: async () => {
      const r = await qe({ selector: opts.buttonSelector || "Button[name=MX Button]" });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const n = (r.ok.nodes || []).length;
      return okc(n === 1, "ax", `${n} 个命中`);
    },
    click_button: async () => {
      const before = await count();
      const n = await findAny("MX Button");
      if (!n) return okc(false, "ax", "树里没有 MX Button");
      const r = await c.toolErr("desktop_do", { ref: n.ref });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const s = await waitStatus("clicked:button");
      const after = await count();
      return okc(s === "clicked:button" && after === before + 1, "ax", `status=${s} count ${before}→${after}`);
    },
    type_single: async () => {
      const n = await findAny(opts.fieldName || "MX Field");
      if (!n) return okc(false, "ax", "没有 MX Field");
      const r = await c.toolErr("desktop_batch", {
        actions: [
          { tool: "desktop_do", params: { ref: n.ref } },
          { tool: "desktop_input", params: { ...T, text: "MX 单行 abc" } },
          // 回车才提交：NSTextField 的 target/action 只在提交时触发，光打字不写 status。
          { tool: "desktop_input", params: { ...T, keys: ["return"] } },
        ],
      });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const s = await waitStatus((x) => x === "field:MX 单行 abc");
      return okc(s === "field:MX 单行 abc", "ax", `status=${s}`);
    },
    type_multi: async () => {
      const n = (await findAny(opts.multiName || "MX Multi")) || (await find(opts.multiName || "MX Multi", { actionable: false }));
      if (!n) return okc(false, "ax", "没有 MX Multi");
      const text = "第一行 line1\n第二行 line2\n第三行 line3";
      const r = await c.toolErr("desktop_do", { ref: n.ref, value: text });
      if (r.error) {
        // 有的栈的多行控件不接受 AXValue 写入；退回「聚焦 + 打字」
        const b = await c.toolErr("desktop_batch", {
          actions: [
            { tool: "desktop_do", params: { ref: n.ref, focus: true } },
            { tool: "desktop_input", params: { ...T, text } },
          ],
        });
        if (b.error) return okc(false, "ax", (r.error + " / " + b.error).slice(0, 200));
      }
      const s = await waitStatus((x) => x.startsWith("multi:"));
      const want = String(text.length);
      return okc(s === `multi:${want}`, "ax", `status=${s} 期望 multi:${want}`);
    },
    /// 断言写成「翻到另一边」而不是「翻到 on」：挑衅那一轮是第二次按同一个复选框，
    /// 写死 on 的话第二次必然红，红的却是测试的记性不好，不是产品。
    checkbox: async () => {
      const n = await findAny("MX Check");
      if (!n) return okc(false, "ax", "没有 MX Check");
      const want = String(n.value || "0") === "1" ? "check:off" : "check:on";
      const r = await c.toolErr("desktop_do", { ref: n.ref });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const s = await waitStatus(want);
      return okc(s === want, "ax", `status=${s} 期望 ${want}`);
    },
    radio: async () => {
      const n = await findAny("MX Radio B");
      if (!n) return okc(false, "ax", "没有 MX Radio B");
      const r = await c.toolErr("desktop_do", { ref: n.ref });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const s = await waitStatus("radio:B");
      return okc(s === "radio:B", "ax", `status=${s}`);
    },
    /// 选一个和现在**不一样**的项：选中已经选中的那项不会触发 change，
    /// 挑衅那一轮会红在「没反应」上，而那不是产品的事。
    popup: async () => {
      const n = await findAny("MX Popup");
      if (!n) return okc(false, "ax", "没有 MX Popup");
      const cur = String(n.value || "");
      const want = cur === "MX Opt Two" ? "MX Opt Three" : "MX Opt Two";
      const open = await c.toolErr("desktop_do", { ref: n.ref });
      if (open.error) return okc(false, "ax", open.error.slice(0, 200));
      await qe({ filter: { text: want }, until: { mode: "appear", timeout_ms: 2500 } });
      const item = await findAny(want);
      if (!item) return okc(false, "ax", `菜单打开了但树里没有 ${want}`);
      const pick = await c.toolErr("desktop_do", { ref: item.ref });
      if (pick.error) return okc(false, "ax", pick.error.slice(0, 200));
      const s = await waitStatus(`popup:${want}`);
      return okc(s === `popup:${want}`, "ax", `status=${s}（从 ${cur} 选到 ${want}）`);
    },
    slider: async () => {
      const n = (await findAny("MX Slider")) || (await (async () => (await q({ filter: { roles: ["AXSlider"] } })).nodes?.[0])());
      if (!n) return okc(false, "ax", "没有 MX Slider");
      const r = await c.toolErr("desktop_do", { ref: n.ref, value: 75 });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const s = await waitStatus((x) => x.startsWith("slider:"));
      return okc(s === "slider:75", "ax", `status=${s}`);
    },
    /// 列表第 50 行（下标 49）：先按坐标滚到它，再按坐标点它——AX 选中不需要滚动，
    /// 而这一格要测的正是「看不见的行能不能被滚出来点到」。
    /// 列表第 50 行（下标 49）：先按坐标滚到它，再按坐标点它——AX 选中不需要滚动，
    /// 而这一格要测的正是「看不见的行能不能被滚出来点到」。
    ///
    /// 滚多少是**量出来的**，不是猜的：先滚一格量出「一格滚多少像素」，再算还差几格。
    /// 固定滚 N 格的写法实测会滚过头——列表滚到底之后第 49 行跑到视口**上方**，那一发
    /// 按坐标的点击就落到窗口顶部的控件上（本机实测落在下拉按钮上、开出一个菜单，
    /// 之后每一格都读不到东西，红成一串「树里没有 X」）。
    list_row50: async () => {
      const listNode = (await findAny(opts.listName || "MX List")) || (await find(opts.listName || "MX List", { actionable: false }));
      if (!listNode?.frame) return okc(false, "ax", "没有 MX List（或它没有 frame）");
      const [lx, ly, lw, lh] = listNode.frame;
      const rowFrame = async () => (await find("MX Row 49"))?.frame;
      let f0 = await rowFrame();
      if (!f0) return okc(false, "ax", "树里没有 MX Row 49");
      const inside = (f) => f && f[1] >= ly && f[1] + f[3] <= ly + lh;
      let perTick = null, guard = 0;
      while (!inside(f0) && guard++ < 12) {
        const dir = f0[1] > ly ? -1 : 1;                       // 在视口下方就往下滚
        const want = f0[1] - (ly + Math.max(0, lh / 2 - f0[3] / 2));
        const ticks = perTick ? Math.max(1, Math.min(8, Math.round(Math.abs(want) / perTick))) : 1;
        const before = f0[1];
        const sc = await c.toolErr("desktop_pointer", { ...T, op: "scroll", ref: listNode.ref, dy: dir * ticks });
        if (sc.error) return okc(false, "pointer/scroll", sc.error.slice(0, 200));
        await sleep(200);
        const f1 = await rowFrame();
        if (!f1) return okc(false, "ax", "滚了一下之后 MX Row 49 不见了");
        if (f1[1] !== before) perTick = Math.abs(f1[1] - before) / ticks;
        else if (perTick) break;                               // 滚不动了
        f0 = f1;
      }
      if (!inside(f0)) return okc(false, "pointer/scroll", `滚了 ${guard} 轮仍然没把第 50 行带进视口（行 y=${f0?.[1]}，视口 ${ly}–${ly + lh}）`);
      const [x, y, w, h] = f0;
      const r = await c.toolErr("desktop_pointer", { ...T, x: Math.round(x + w / 2), y: Math.round(y + h / 2) });
      if (r.error) return okc(false, "pointer", r.error.slice(0, 200));
      let s = await waitStatus("row:49", 1500);
      if (s === "row:49") return okc(true, r.ok?.method || "event_record", `坐标点击选中，滚了 ${guard} 轮，行 frame=${f0.join(",")}`);
      // 坐标点击没选中：改走 AX。两条都记下来——「哪条能用」比「这一格红了」有用得多。
      const ax = await c.toolErr("desktop_do", { ref: (await find("MX Row 49")).ref, select: true });
      if (ax.error) return okc(false, "pointer+ax 都不行", `坐标点击后 status=${s}；AX 选中也失败：${ax.error.slice(0, 140)}`);
      s = await waitStatus("row:49");
      return okc(s === "row:49", "ax（坐标点击不生效）",
        `滚了 ${guard} 轮到 frame=${f0.join(",")}，坐标点击(${r.ok?.method})送达但没选中；AX select 选中了 → ${s}`);
    },
    tabs: async () => {
      const n = await findAny("MX Tab Two");
      if (!n) return okc(false, "ax", "没有 MX Tab Two");
      const r = await c.toolErr("desktop_do", { ref: n.ref });
      if (r.error) return okc(false, "ax", r.error.slice(0, 200));
      const s = await waitStatus("tab:two");
      return okc(s === "tab:two", "ax", `status=${s}`);
    },
    drag: async () => {
      const src = (await findAny("MX DragSrc")) || (await find("MX DragSrc", { actionable: false }));
      const dst = (await findAny("MX DropTarget")) || (await find("MX DropTarget", { actionable: false }));
      if (!src?.frame || !dst?.frame) return okc(false, "ax", "拖拽的两端至少一端没有 frame");
      const [sx, sy, sw, sh] = src.frame;
      const [dx, dy, dw, dh] = dst.frame;
      const r = await c.toolErr("desktop_pointer", {
        ...T, op: "drag",
        from_x: Math.round(sx + sw / 2), from_y: Math.round(sy + sh / 2),
        to_x: Math.round(dx + dw / 2), to_y: Math.round(dy + dh / 2),
      });
      if (r.error) return okc(false, "pointer", r.error.slice(0, 200));
      const s = await waitStatus("drop:ok");
      return okc(s === "drop:ok", r.ok?.method || "event_record", `status=${s}`);
    },
    context_menu: async () => {
      const pad = (await findAny("MX CtxPad")) || (await find("MX CtxPad", { actionable: false }));
      if (!pad) return okc(false, "ax", "没有 MX CtxPad");
      const r = await c.toolErr("desktop_pointer", { ...T, button: "right", ref: pad.ref });
      if (r.error) return okc(false, "pointer", r.error.slice(0, 200));
      const delivered = await waitStatus((x) => x.startsWith("rightclick:"), 2500);
      const up = await qe({ filter: { text: "MX Context Action" }, until: { mode: "appear", timeout_ms: 2500 } });
      const item = up.ok?.nodes?.[0];
      if (!item) {
        return okc(false, r.ok?.method || "event_record",
          `右键送达=${delivered.startsWith("rightclick:")}（${delivered}），但菜单没出现/没留住`);
      }
      await c.toolErr("desktop_do", { ref: item.ref });
      const s = await waitStatus("context:action");
      return okc(s === "context:action", r.ok?.method || "event_record", `送达=${delivered} 最终=${s}`);
    },
    modal: async () => {
      const n = await findAny("MX Modal");
      if (!n) return okc(false, "ax", "没有 MX Modal");
      const open = await c.toolErr("desktop_do", { ref: n.ref });
      if (open.error) return okc(false, "ax", open.error.slice(0, 200));
      const up = await qe({ filter: { text: "MX Confirm" }, until: { mode: "appear", timeout_ms: 5000 } });
      const confirm = up.ok?.nodes?.[0] || (await findAny("MX Confirm"));
      if (!confirm) return okc(false, "ax", "模态开了但树里没有 MX Confirm");
      await c.toolErr("desktop_do", { ref: confirm.ref });
      const s = await waitStatus("modal:confirmed");
      return okc(s === "modal:confirmed", "ax", `status=${s} wokeOn=${up.ok?.until?.wokeOn}`);
    },
    /// scope:"menubar" 返回的是 `items`（带 `path` 的扁平清单），不是 `nodes`。
    menubar: async () => {
      const r = await qe({ scope: "menubar", menu: "MXActions", max: 60 });
      if (r.error) return okc(false, "ax/menubar", r.error.slice(0, 200));
      const items = r.ok.items || [];
      const item = items.find((n) => /MX Do Thing/.test(n.path || ""));
      if (!item) return okc(false, "ax/menubar", `MXActions 菜单里没有 MX Do Thing（${items.length} 项：${items.map((i) => i.path).slice(0, 5).join(" / ")}）`);
      const d = await c.toolErr("desktop_do", { ref: item.ref });
      if (d.error) return okc(false, "ax/menubar", d.error.slice(0, 200));
      const s = await waitStatus("menu:do-thing");
      return okc(s === "menu:do-thing", "ax/menubar", `status=${s}`);
    },
    shortcut: async () => {
      const r = await c.toolErr("desktop_input", { ...T, keys: ["cmd+s"] });
      if (r.error) return okc(false, "input", r.error.slice(0, 200));
      const step = (r.ok.steps || [])[0] || {};
      const s = await waitStatus("menu:save");
      return okc(s === "menu:save", step.method || "key", `status=${s} method=${step.method} item=${step.menuItem || ""}`);
    },
    wait_delayed: async () => {
      const n = await findAny("MX Delay");
      if (!n) return okc(false, "ax", "没有 MX Delay");
      await c.toolErr("desktop_do", { ref: n.ref });
      const t0 = Date.now();
      const r = await qe({ filter: { text: "MX Delayed" }, until: { mode: "appear", timeout_ms: 4000 } });
      const met = r.ok?.until?.met === true;
      return okc(met, "ax/until", `met=${met} wokeOn=${r.ok?.until?.wokeOn} 等了 ${Date.now() - t0}ms`);
    },
    screenshot: async () => {
      const r = await c.toolErr("desktop_screenshot", { ...T });
      if (r.error) return okc(false, "screencapture", r.error.slice(0, 200));
      return okc(true, "screencapture", `${r.ok.path || ""} ${r.ok.width || ""}x${r.ok.height || ""}`);
    },
    setProvoke: async (on) => {
      const n = await findAny("MX Provoke");
      if (!n) return false;
      const cur = String(n.value || "0");
      if ((cur === "1") === on) return true;
      await c.toolErr("desktop_do", { ref: n.ref });
      await waitStatus(on ? "provoke:on" : "provoke:off", 3000);
      return true;
    },
  };
}

// ── CDP 通道的驱动（Electron）───────────────────────────────────────────────
function cdpDriver(c, target) {
  const T = target;
  const w = (args) => c.toolErr("desktop_web", { ...T, ...args });
  const okc = (ok, channel, detail) => ({ ok, channel, detail });
  const evalJs = async (expr) => {
    const r = await w({ op: "eval", expression: expr });
    return r.error ? `<err ${r.error.slice(0, 80)}>` : r.ok.result?.value ?? r.ok.value ?? JSON.stringify(r.ok).slice(0, 120);
  };
  const status = async () => String(await evalJs("document.getElementById('mx-status').textContent")).replace(/^status: /, "");
  const count = async () => Number(String(await evalJs("document.getElementById('mx-count').textContent")).replace(/^count: /, ""));
  async function waitStatus(expect, ms = 4000) {
    const deadline = Date.now() + ms;
    let last = "";
    while (Date.now() < deadline) {
      last = await status();
      if (typeof expect === "function" ? expect(last) : last === expect) return last;
      await sleep(100);
    }
    return last;
  }
  const click = (selector) => w({ op: "click", selector });

  return {
    status, count, waitStatus,
    read_window: async () => {
      const r = await w({ op: "read", maxElements: 200 });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      return okc((r.ok.elements || []).length > 0, "cdp", `${(r.ok.elements || []).length} 个元素`);
    },
    query: async () => {
      const r = await w({ op: "read", container: "#mx-list", maxElements: 80 });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      return okc((r.ok.elements || []).length > 0, "cdp", `#mx-list 里 ${(r.ok.elements || []).length} 项`);
    },
    /// 「不先读就寻址」在 CDP 这边就是按 CSS selector 直接动作。
    /// （`op:"read", container:"#mx-button"` 不算：container 只走**后代**，
    /// 元素自己不在结果里——第一版就是这么把这格记成 0 命中的。）
    selector: async () => {
      const before = await count();
      const r = await w({ op: "click", selector: "#mx-button" });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const after = await waitStatus("clicked:button") === "clicked:button" ? await count() : NaN;
      return okc(after === before + 1, "cdp", `#mx-button 直接点中，count ${before}→${after}`);
    },
    click_button: async () => {
      const before = await count();
      const r = await click("#mx-button");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus("clicked:button");
      const after = await count();
      return okc(s === "clicked:button" && after === before + 1, "cdp", `status=${s} count ${before}→${after}`);
    },
    type_single: async () => {
      const r = await w({ op: "type", selector: "#mx-field", text: "MX 单行 abc", clear: true });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus("field:MX 单行 abc");
      return okc(s === "field:MX 单行 abc", "cdp", `status=${s}`);
    },
    type_multi: async () => {
      const text = "第一行 line1\n第二行 line2\n第三行 line3";
      const r = await w({ op: "type", selector: "#mx-multi", text, clear: true });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus((x) => x.startsWith("multi:"));
      return okc(s === `multi:${text.length}`, "cdp", `status=${s} 期望 multi:${text.length}`);
    },
    checkbox: async () => {
      // 断言的是「点一下就翻」，不是「一定变成 on」：这一行在挑衅轮里会被跑第二遍，
      // 写死 on 的话第二遍必然红，而红的原因是复选框本来就已经被勾上了，不是通道坏了。
      const was = await evalJs("document.getElementById('mx-check').checked");
      const want = was === true || was === "true" ? "check:off" : "check:on";
      const r = await click("#mx-check");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus(want);
      return okc(s === want, "cdp", `status=${s}（点前 checked=${was}，期望 ${want}）`);
    },
    radio: async () => {
      const r = await click("#mx-radio-b");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus("radio:B");
      return okc(s === "radio:B", "cdp", `status=${s}`);
    },
    popup: async () => {
      // <select> 的原生弹层不在 DOM 里（它是系统菜单），CDP 只能设值并派发 change。
      const r = await w({
        op: "eval",
        expression:
          "(()=>{const s=document.getElementById('mx-popup');s.value='MX Opt Two';s.dispatchEvent(new Event('change'));return s.value})()",
      });
      if (r.error) return okc(false, "cdp/eval", r.error.slice(0, 200));
      const s = await waitStatus("popup:MX Opt Two");
      return okc(s === "popup:MX Opt Two", "cdp/eval", `status=${s}（原生 select 弹层不在 DOM 里，只能设值）`);
    },
    slider: async () => {
      const r = await w({
        op: "eval",
        expression:
          "(()=>{const s=document.getElementById('mx-slider');s.value=75;s.dispatchEvent(new Event('input'));return s.value})()",
      });
      if (r.error) return okc(false, "cdp/eval", r.error.slice(0, 200));
      const s = await waitStatus("slider:75");
      return okc(s === "slider:75", "cdp/eval", `status=${s}`);
    },
    list_row50: async () => {
      const sc = await w({ op: "eval", expression: "document.getElementById('mx-row-49').scrollIntoView(); 1" });
      if (sc.error) return okc(false, "cdp/eval", sc.error.slice(0, 200));
      await sleep(200);
      const r = await click("#mx-row-49");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus("row:49");
      return okc(s === "row:49", "cdp", `status=${s}`);
    },
    tabs: async () => {
      const r = await click("#mx-tab-two");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus("tab:two");
      return okc(s === "tab:two", "cdp", `status=${s}`);
    },
    drag: async () => {
      // op:"drag" 走 Input.dispatchMouseEvent 的 press → 多步 move → release，是**真事件**
      // （isTrusted），不是页面里 dispatch 一个 MouseEvent。
      const r = await w({ op: "drag", selector: "#mx-dragsrc", toSelector: "#mx-droptarget" });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const s = await waitStatus("drop:ok");
      return okc(s === "drop:ok", "cdp", `status=${s}（op:"drag"，${r.ok.steps} 步真事件）`);
    },
    context_menu: async () => {
      const r = await w({ op: "click", selector: "#mx-ctxpad", button: "right" });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const delivered = await waitStatus((x) => x.startsWith("rightclick:"), 2500);
      if (!delivered.startsWith("rightclick:")) return okc(false, "cdp", `右键没送到：${delivered}`);
      const pick = await click("#mx-ctxitem");
      if (pick.error) return okc(false, "cdp", pick.error.slice(0, 200));
      const s = await waitStatus("context:action");
      return okc(s === "context:action", "cdp", `送达=${delivered} 最终=${s}`);
    },
    modal: async () => {
      const r = await click("#mx-modal-open");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      await sleep(200);
      const p = await click("#mx-confirm");
      if (p.error) return okc(false, "cdp", p.error.slice(0, 200));
      const s = await waitStatus("modal:confirmed");
      return okc(s === "modal:confirmed", "cdp", `status=${s}`);
    },
    menubar: async () => {
      // 菜单栏是原生的，不在渲染进程里——这一格必须换 AX 通道，如实标注。
      const r = await c.toolErr("desktop_query", { ...T, scope: "menubar", menu: "MXActions", max: 60 });
      if (r.error) return okc(false, "ax/menubar（CDP 够不到）", r.error.slice(0, 200));
      const items = r.ok.items || [];
      const item = items.find((n) => /MX Do Thing/.test(n.path || ""));
      if (!item) return okc(false, "ax/menubar（CDP 够不到）", `没有 MX Do Thing（${items.length} 项）`);
      await c.toolErr("desktop_do", { ref: item.ref });
      const s = await waitStatus("menu:do-thing");
      return okc(s === "menu:do-thing", "ax/menubar（CDP 够不到）", `status=${s}`);
    },
    shortcut: async () => {
      // README 说明：Cmd 组合键这条通道不发（会把调试端点挂死），应当被拒绝。
      const r = await w({ op: "key", key: "s", modifiers: ["meta"] });
      if (!r.error && !/refus/i.test(JSON.stringify(r.ok))) {
        const s = await waitStatus("menu:save", 2000);
        return okc(s === "menu:save", "cdp/key", `status=${s}`);
      }
      const viaInput = await c.toolErr("desktop_input", { ...T, keys: ["cmd+s"] });
      if (viaInput.error) return okc(false, "cdp 拒绝 → input 也失败", viaInput.error.slice(0, 160));
      const s = await waitStatus("menu:save");
      return okc(s === "menu:save", "cdp 拒绝 → ax/input", `CDP 拒发 Cmd 组合（按设计），改走 desktop_input：status=${s}`);
    },
    wait_delayed: async () => {
      const r = await click("#mx-delay");
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      const t0 = Date.now();
      // op:"wait" 由页内 MutationObserver 经 binding 推回来唤醒，不是我们这边轮询。
      const wr = await w({ op: "wait", selector: "#mx-delayed", timeout: 4000 });
      if (wr.error) return okc(false, "cdp", wr.error.slice(0, 200));
      return okc(wr.ok.matched === true, "cdp/notify",
        `${Date.now() - t0}ms，wokeOn=${wr.ok.wokeOn}，读页 ${wr.ok.evals} 次`);
    },
    screenshot: async () => {
      const r = await w({ op: "screenshot" });
      if (r.error) return okc(false, "cdp", r.error.slice(0, 200));
      return okc(true, "cdp", `${r.ok.path || ""} ${r.ok.bytes || ""}B`);
    },
    setProvoke: async (on) => {
      await w({ op: "eval", expression: `(()=>{const c=document.getElementById('mx-provoke'); if(c.checked!==${on}){c.click();} return c.checked})()` });
      await sleep(300);
      return true;
    },
  };
}

// ── 矩阵的行 ───────────────────────────────────────────────────────────────
const ROWS = [
  ["read_window", "读树 read_window"],
  ["query", "query 过滤"],
  ["selector", "selector 寻址"],
  ["click_button", "点按钮"],
  ["type_single", "单行打字"],
  ["type_multi", "多行打字（换行+中文）"],
  ["checkbox", "复选"],
  ["radio", "单选"],
  ["popup", "下拉选项"],
  ["slider", "滑块设值"],
  ["list_row50", "滚到第 50 行并点它"],
  ["tabs", "切标签页"],
  ["drag", "拖拽"],
  ["context_menu", "右键菜单"],
  ["modal", "打开模态并关闭"],
  ["menubar", "菜单栏项"],
  ["shortcut", "快捷键 cmd+s"],
  ["wait_delayed", "等 500ms 后出现的元素"],
  ["screenshot", "截图"],
];
/// 挑衅开着的时候重复这五个动作——它们各自代表一条通道（AX 动作、文本注入、
/// 事件记录坐标、菜单、读）。
const PROVOKE_ROWS = ["click_button", "type_single", "checkbox", "popup", "read_window"];


// ───────────────────────────────────────────────────────────────────────────
// 主流程
// ───────────────────────────────────────────────────────────────────────────
const ARGV = process.argv.slice(2);
const ONLY = (ARGV.find((a) => a.startsWith("--only=")) || "").slice(7);
const MD_ONLY = ARGV.includes("--md");

function build(script) {
  execSync(`bash "${join(ROOT, script)}"`, { stdio: "inherit" });
}
/// 收进程的两条判据（自己起的按 pid 收、上一轮残留按「没人认领」收）都在
/// test/lib/procs.mjs 里，全仓共用一份。这一套原来自带一份实现——而漏掉任何一条
/// 判据的代价都是「打死别人正在用的那个进程」，所以它只该有一个地方。

/// 上一轮留下来的 fixture 会顶住同名检查（新实例等 4 秒然后 exit 3），而那 4 秒里它
/// 还没起 NSApplication——于是每一次调用都答 `app_lookup_failed`，读起来像产品坏了。
///
/// 三条判据缺一不可：basename 以 `aom-mx-` 开头、路径形如 `<检出>/bin/<名字>`、
/// **ppid == 1**。第三条是实测逼出来的：`test/matrix-guard.mjs` 用的是同一批
/// `aom-mx-*` fixture，少了它，这里一扫就把人家正在托管、正在挑衅的那个 SIGTERM 掉
/// （2026-09-05 15:47:14 抓到：matrix-guard 的 fixture pid 75918 在风暴第 7 秒收到
/// `SIGNAL 15`，同一分钟里 matrix 的 `aom-cover` / `aom-mx-electron` 出现在采样器
/// 时间线上）。这是 docs/MATRIX-notes.md 那条「fixture 风暴期偶发无痕自退」的一半根因。
///
/// 采样器和监听器**不在**清理范围里：它们是这一轮自己起的。第一版漏了这一条，于是
/// 每次跑测的第一件事就是杀掉刚起的采样器 —— 之后每一格都报「前台零翻转」，而那只是
/// 因为没有人在看。一次什么都没测的全绿，比一条红危险得多。
function killStaleFixtures() {
  reapOrphans(["aom-mx-*"], { exclude: ["aom-mx-sampler", "aom-mx-listen"] });
}

const FIXTURES = {
  appkit: {
    label: "Swift / AppKit 原生",
    build: "test/fixture/appkit/build.sh",
    exe: join(ROOT, "bin", "aom-mx-appkit"),
    channel: "ax",
  },
  swiftui: {
    label: "SwiftUI 原生",
    build: "test/fixture/swiftui/build.sh",
    exe: join(ROOT, "bin", "aom-mx-swiftui"),
    channel: "ax",
    // SwiftUI 把 accessibilityLabel 挂到了外层 AXScrollArea 上，AXTextArea 自己没有名字
    opts: { multiName: "MX Multi" },
  },
  tauri: {
    label: "Tauri v2（accessory）",
    build: "test/fixture/tauri/build.sh",
    exe: join(ROOT, "test/fixture/tauri/dist/aom-mx-tauri.app/Contents/MacOS/aom-mx-tauri"),
    channel: "ax",
  },
  "electron-cdp": {
    label: "Electron（应用对象通道 CDP）",
    build: "test/fixture/electron/build.sh",
    bundle: join(ROOT, "test/fixture/electron/dist/aom-mx-electron.app"),
    channel: "cdp",
  },
  "electron-ax": {
    label: "Electron（同一个进程，改走 AX）",
    channel: "ax",
    sharesWith: "electron-cdp",
  },
  browser: {
    label: "浏览器里的网页（独立 profile 的 Chrome）",
    exe: join(ROOT, "test/fixture/browser/run.sh"),
    channel: "ax",
    stealsFront: true,
  },
};

/// 这四栈本机没有 fixture（见 docs/MATRIX-notes.md 的「没建成的 fixture」），只做只读。
/// `launch` 为真的那两个允许由 helper `open {activate:false}` 后台拉起、测完收掉——
/// 它们是工具/系统自带应用，拉起来没有副作用。**企业微信和 JetBrains 不拉**：
/// 前者一起来就登录并弹通知，后者会索引工程；只有它们已经在跑时才读。
const READONLY = [
  { id: "qt", label: "Qt（只读）", candidates: ["PixPin", "Free Download Manager"], launch: "Free Download Manager" },
  { id: "jvm", label: "JVM / JetBrains（只读，只在已经跑着时）", candidates: ["WebStorm", "IntelliJ IDEA CE", "PyCharm"], bundleIds: ["com.jetbrains.WebStorm", "com.jetbrains.intellij.ce", "com.jetbrains.pycharm"] },
  // 候选**必须也按 bundle id 认**：这一格长期报「候选都没在跑」，而企业微信一直开着——
  // 它的 localizedName 是 "WeCom"，和 bundle 显示名 "企业微信" 不是一个字符串。
  // 按名字认应用是这个仓库里反复出问题的那一类（见 test/lib/procs.mjs 的注释），这里也一样。
  { id: "flutter", label: "Flutter（只读，只在已经跑着时）", candidates: ["企业微信", "WeCom"], bundleIds: ["com.tencent.WeWorkMac"] },
  { id: "catalyst", label: "Catalyst（只读，系统自带）", candidates: ["Weather", "天气"], launch: "Weather" },
];

/// 一个栈跑完之后，如果前台还没回到用户那个应用，就把它还回去。
/// 为什么必须做：挑衅那一轮 fixture 会把前台抢走并**留在那儿**；它被收掉之后前台
/// 也不会自动回到用户的应用。实测过一次——SwiftUI 那个 fixture 在挑衅中途退出，
/// 之后每一格都报「离开基线 Xms → aom-mx-swiftui」，整整三个栈的前台数据全是上一个
/// 栈的残影。还的对象只有一个：采样器开头记下的那个应用，也就是用户自己的。
async function restoreBaselineFront(sampler) {
  const last = [...sampler.events].reverse().find((e) => e.k === "F");
  if (!last || last.pid === sampler.baselinePid) return;
  if (!sampler.baselineName) return;
  console.log(`  前台停在 ${last.name}，还给 ${sampler.baselineName}`);
  try {
    execSync(`osascript -e 'tell application "${sampler.baselineName}" to activate'`);
  } catch (e) {
    console.log(`  （还不回去：${String(e.message || e).slice(0, 120)}）`);
  }
  await sleep(900);
}

async function runStack(c, sampler, id, spec, out) {
  const cells = {};
  const cell = makeRunner(sampler, cells);
  const meta = { label: spec.label, channel: spec.channel };
  console.log(`\n=== ${id} — ${spec.label} ===`);

  if (spec.stealsFront && !machineIdle()) {
    console.log(`SKIP ${id}: 这个 fixture 启动时必然自激活（浏览器没有 accessory 模式），` +
      `而机器此刻有人在用（${humanIdleSeconds()}s 前刚有硬件输入）。不和人抢。`);
    out[id] = { meta, skipped: "启动必抢前台，且机器有人在用" };
    return;
  }

  let proc = null, pid = null, driver = null, opened = null;
  try {
    if (spec.build) build(spec.build);
    if (spec.channel === "cdp") {
      const r = await c.toolErr("desktop_app", { op: "open", app: spec.bundle });
      if (r.error) throw new Error("open 失败: " + r.error.slice(0, 200));
      opened = r.ok;
      pid = r.ok.app?.pid;
      meta.cdpPort = r.ok.cdp?.port;
      meta.cdpReadyMs = r.ok.cdp?.readyMs;
      meta.tookForeground = r.ok.tookForeground ?? null;
      meta.focusNote = r.ok.focusNote ?? null;
      await sleep(2500);
      driver = cdpDriver(c, { pid });
    } else if (spec.sharesWith) {
      pid = out[spec.sharesWith]?.meta?.pid;
      if (!pid) throw new Error(`${spec.sharesWith} 没有跑起来，没法复用它的进程`);
      driver = axDriver(c, { pid }, spec.opts);
    } else {
      proc = spawn(spec.exe, [], { stdio: "ignore" });
      proc.on("error", (e) => console.log(`  !! fixture spawn 失败：${String(e.message || e)}`));
      pid = proc.pid;
      // 起没起来要**问出来**，不能靠 sleep 猜。同名守卫会让新实例先等 4 秒再 exit 3，
      // 那段时间里 NSApplication 还没跑，每次调用都答 app_lookup_failed。
      const upAt = Date.now();
      let up = false;
      while (Date.now() - upAt < 20000) {
        await sleep(400);
        if (proc.exitCode !== null) throw new Error(`fixture 起来就退了（exit ${proc.exitCode}）——多半是同名实例已经在跑`);
        const probe = await c.toolErr("desktop_query", { pid, max: 10 });
        if (!probe.error) { up = true; break; }
      }
      if (!up) throw new Error("fixture 起来了但 20s 内一直读不到（app_lookup_failed / no_windows）");
      meta.startupMs = Date.now() - upAt;
      driver = axDriver(c, { pid }, spec.opts);
    }
    meta.pid = pid;

    for (const [row] of ROWS) {
      if (!driver[row]) { cells[row] = { ok: false, channel: "n/a", detail: "这个驱动没有实现这一行" }; continue; }
      await cell(row, driver[row]);
    }

    // ── 自激活挑衅：开着它把五个动作再跑一遍 ────────────────────────────
    console.log(`  -- 打开 MX Provoke（应用每 300ms 自己 activate 一次，还每 3s 弹新窗口）--`);
    const armed = await driver.setProvoke(true);
    if (!armed) {
      cells["provoke:armed"] = { ok: false, channel: "-", detail: "打不开挑衅开关" };
    } else {
      const armedStatus = await driver.status();
      meta.provokeStatus = armedStatus;
      console.log(`     （fixture 报 status=${armedStatus}）`);
      await sleep(1200);  // 让它先抢几轮
      for (const row of PROVOKE_ROWS) {
        if (!driver[row]) continue;
        await cell("provoke:" + row, driver[row]);
      }
      // 第二轮：同样的挑衅，但这次把应用**托管**起来。前台守卫按设计只覆盖
      // 「被托管的、helper 自己拉起的、动作观察窗内的」应用——上面那轮是自己 spawn 的
      // 裸进程，守卫根本不管它，所以那轮量的是「没有守卫时会怎样」。这一轮才是守卫的考卷。
      const held = await c.toolErr("desktop_session", { op: "hold", pid });
      meta.held = held.error ? `hold 失败：${held.error.slice(0, 160)}` : "held";
      console.log(`  -- desktop_session hold → ${meta.held}，同一套挑衅再跑一遍 --`);
      if (!held.error) {
        await sleep(1500);
        for (const row of PROVOKE_ROWS) {
          if (!driver[row]) continue;
          await cell("hold+provoke:" + row, driver[row]);
        }
        await c.toolErr("desktop_session", { op: "release", pid });
        await sleep(400);
      }
      await driver.setProvoke(false);
      await sleep(500);
    }
  } catch (e) {
    meta.error = String(e.message || e).slice(0, 300);
    console.log(`  !! ${meta.error}`);
  } finally {
    // electron-ax 复用 electron-cdp 的进程，收尾由后者负责
    if (!spec.sharesWith && (pid || proc)) {
      if (spec.channel === "cdp") {
        // 留给 electron-ax 用；由调用方在两个栈都跑完之后收
        meta.leaveRunning = true;
      } else {
        await killPid(pid, id, proc);
      }
    }
  }
  out[id] = { meta, cells };
}

async function runReadonly(c, sampler, entry, out) {
  const cells = {};
  const cell = makeRunner(sampler, cells);
  const list = await c.tool("desktop_app", { op: "list" });
  const matches = (a) => entry.candidates.includes(a.name) || (entry.bundleIds || []).includes(a.bundleId);
  let hitApp = (list.apps || []).find(matches);
  let hit = hitApp?.name;
  console.log(`\n=== ${entry.id} — ${entry.label} ===`);
  let launched = null;
  if (!hit && entry.launch) {
    const r = await c.toolErr("desktop_app", { op: "open", app: entry.launch, activate: false });
    if (!r.error) {
      launched = r.ok.app?.pid;
      console.log(`  后台拉起 ${entry.launch}（activate:false，pid ${launched}，tookForeground=${r.ok.tookForeground}）`);
      await sleep(4000);
      hit = entry.launch;
    } else {
      console.log(`  拉不起来 ${entry.launch}：${r.error.slice(0, 160)}`);
    }
  }
  if (!hit) {
    console.log(`SKIP ${entry.id}: 候选 ${entry.candidates.join(" / ")} 一个都没在跑。只读用例不去拉起别人的应用。`);
    out[entry.id] = { meta: { label: entry.label, readonly: true }, skipped: `候选都没在跑：${entry.candidates.join("/")}` };
    return;
  }
  const list2 = await c.tool("desktop_app", { op: "list" });
  const app = (list2.apps || []).find((a) => a.name === hit) || (list2.apps || []).find(matches) || { pid: launched };
  const meta = { label: entry.label, readonly: true, app: hit, pid: app.pid, stack: app.stack, launchedByUs: !!launched };
  const T = { pid: app.pid };
  // 前提：AX 此刻**看得见**这个应用的窗口吗。看不见的原因通常和这个栈毫无关系——
  // 用户把它停在自己的全屏 Space 上，而我们在另一个 Space；macOS 就把那扇窗口从
  // AXWindows 里藏起来（窗口服务器照样看得见，overview 会报 axHidden:true）。
  // 不先判这一条，七格会一起 MISS，读起来像「这个栈读不了」，而实际是「这一刻读不到」。
  {
    const axw = await c.toolErr("desktop_app", { op: "windows", ...T });
    const cgw = await c.toolErr("desktop_overview", { other_spaces: true });
    const cgCount = ((cgw.ok?.apps || []).find((a) => a.pid === app.pid)?.windows || [])
      .filter((w) => (w.frame?.[2] ?? 0) > 200 && (w.frame?.[3] ?? 0) > 200).length;
    if (!(axw.ok?.windows || []).length && cgCount > 0) {
      const why = `AX 此刻看不见 ${hit} 的任何窗口（窗口服务器数得出 ${cgCount} 扇）——`
        + `多半是它停在自己的全屏 Space 上，而这一跑在别的 Space。这不是这个栈的性质。`;
      console.log(`SKIP ${entry.id}: ${why}`);
      out[entry.id] = { meta: { ...meta }, skipped: why };
      if (launched) await killPid(launched, entry.id);
      return;
    }
  }
  const d = axDriver(c, T);
  await cell("read_window", d.read_window);
  await cell("query", d.query);
  await cell("screenshot", d.screenshot);
  // 只读格原来只有上面三条，于是「这个栈的通道到底覆盖到哪」在矩阵里是看不出来的。
  // 下面这几条对**任何**应用都安全、可逆、不改变应用状态：按角色过滤、只要可操作的、
  // 菜单栏、搬上舞台再搬回。改状态的那些（点、打字）不在这里——它们要改的是用户自己的
  // 应用，属于一次有人看着的实验，记在 docs/experiments/stacks/ 下。
  await cell("query_roles", async () => {
    const r = await c.toolErr("desktop_query", { ...T, filter: { roles: ["Button", "Cell", "Row", "TextField", "TextArea"] }, max: 500 });
    return { ok: !r.error && (r.ok.nodes || []).length > 0, channel: "ax",
      detail: r.error ? r.error.slice(0, 160) : `${(r.ok.nodes || []).length} 个节点` };
  });
  await cell("query_actionable", async () => {
    const r = await c.toolErr("desktop_query", { ...T, filter: { actionable: true }, max: 500 });
    return { ok: !r.error, channel: "ax", detail: r.error ? r.error.slice(0, 160) : `${(r.ok.nodes || []).length} 个可操作节点` };
  });
  await cell("menubar_read", async () => {
    const r = await c.toolErr("desktop_query", { ...T, scope: "menubar" });
    const n = (r.ok?.nodes || r.ok?.items || []).length;
    return { ok: !r.error && n > 0, channel: "ax", detail: r.error ? r.error.slice(0, 160) : `${n} 条菜单路径` };
  });
  await cell("stage_move_back", async () => {
    const st = await c.toolErr("desktop_session", { op: "stage", stage: "create" });
    if (st.error) return { ok: false, channel: "stage", detail: `舞台建不起来：${st.error.slice(0, 140)}` };
    try {
      const before = (await c.tool("desktop_app", { op: "windows", ...T })).windows?.[0]?.frame;
      const mv = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...T });
      if (mv.error) return { ok: false, channel: "stage", detail: mv.error.slice(0, 200) };
      await sleep(400);
      const bk = await c.toolErr("desktop_session", { op: "stage", stage: "move", ...T, back: true });
      await sleep(1200);
      const after = (await c.tool("desktop_app", { op: "windows", ...T })).windows?.[0]?.frame;
      const same = JSON.stringify(before) === JSON.stringify(after);
      return {
        ok: !mv.error && !bk.error && same, channel: mv.ok?.moved?.[0]?.method || "stage",
        detail: `${JSON.stringify(before)} → 舞台 → ${JSON.stringify(after)}${same ? "" : "（没还回原样）"}`,
      };
    } finally {
      await c.toolErr("desktop_session", { op: "stage", stage: "release" });
    }
  });
  if (launched) await killPid(launched, entry.id);
  // **只读栈跑完也要把前台还回去。** 原来只有 fixture 那几栈的循环调这一句，只读这几栈没有，
  // 于是 `stage_move_back` 把一扇**原生全屏**的窗口搬下舞台时必然发生的那次 Space 切换，
  // 会把用户那个应用留在前台直到整个矩阵跑完。实测（2026-09-06 全量，100ms 采样器）：
  // 企业微信因此在前台待了 **86 秒**，而 `matrix` 是 `scripts/test.sh` 里 **BG_SUITES**
  // 的一员——那张名单的承诺是「这里面没有任何一个会占前台」。
  //
  // 连带的第二笔账：其后的吞键探针拿 `osascript` 报的进程名当 `--expect-front` 的参数，
  // 而那一刻前台是企业微信——它的进程名是「企业微信」、`localizedName` 是 `WeCom`，
  // 两个字符串对不上，护栏于是拒了全部五发，探针打出「注入 0 发、收到 0 个」这种
  // 什么都没验的绿。把前台还回去，这一条也就不会退化。
  await restoreBaselineFront(sampler);
  out[entry.id] = { meta, cells };
}

/// 用户的键盘有没有被吞：注一发 **F16**（本机没有任何应用绑它，落到前台也什么都不做——
/// 本机记忆里那两条「注入的 Escape 被当成用户拒绝」就是这么来的，绝不注可能有副作用的键），
/// 用一个只听不拦的会话级 tap 数它到没到。机器有人在用时整段跳过。
async function keyboardProbe(out) {
  const LISTEN = join(ROOT, "bin", "aom-mx-listen");
  const SRC = join(ROOT, "docs/experiments/no-foreground/listen.swift");
  if (!existsSync(LISTEN) || statSync(LISTEN).mtimeMs < statSync(SRC).mtimeMs) {
    execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${LISTEN}" "${SRC}"`, { stdio: "inherit" });
  }
  if (!machineIdle()) {
    // 两个数都报：`idle` 是原始 HID 空闲（我们自己的注入也顶得动它），`useridle` 是
    // 扣掉自己注入之后的空闲，也就是门槛真正读的那个。只报前者时，一条「0.3s 前刚有
    // 硬件输入」其实是上一格自己打的键，看的人会以为人真的在敲。
    console.log(`\nSKIP 吞键探针：机器有人在用（人 ${userIdleSeconds()}s 前动过；原始 HID 空闲 ${humanIdleSeconds()}s），不往前台注键。`);
    out.keyboardProbe = { skipped: "机器有人在用" };
    return;
  }
  const HIDKEY = join(ROOT, "bin", "aom-hidkey");
  // 前台的名字要**按 `--expect-front` 自己的口径**取。护栏比的是
  // `NSRunningApplication.localizedName` / `bundleIdentifier`，而 `osascript` 的
  // `name of application process` 给的是**进程名**——两者可以不是同一个字符串
  // （企业微信：进程名「企业微信」，`localizedName` 是 `WeCom`）。用错口径的后果不是红，
  // 是护栏拒掉每一发、探针打出「注入 0 发、收到 0 个」这种什么都没验的绿。
  // `aom-hidkey front` 打印的就是护栏那一侧的答案（`ws=<pid> <名字>`）。
  const frontLine = execSync(`"${HIDKEY}" front`).toString().trim();
  const front = /ws=-?\d+ (\S+)/.exec(frontLine)?.[1] ?? "?";
  const listener = spawn(LISTEN, ["6"], { stdio: ["ignore", "pipe", "inherit"] });
  listener.on("error", (e) => console.log(`  !! 键盘监听器起不来：${String(e.message || e)}`));
  let text = "";
  listener.stdout.on("data", (d) => (text += d));
  await sleep(600);
  let posted = 0;
  for (let i = 0; i < 5; i++) {
    try {
      execFileSync(HIDKEY, ["--expect-front", front, "code", "106"]);  // F16：本机无绑定
      posted++;
    } catch { /* 守卫拒了就是拒了，不算失败 */ }
    await sleep(200);
  }
  await new Promise((r) => listener.on("exit", r));
  const arrived = (text.match(/code=106/g) || []).length;
  console.log(`\n吞键探针：注入 ${posted} 发 F16（前台 ${front}），只听 tap 收到 ${arrived} 个 keydown/keyup 事件`);
  out.keyboardProbe = { front, posted, arrivedEvents: arrived, ok: posted > 0 && arrived >= posted };
}

async function main() {
  if (MD_ONLY) { writeMarkdown(); return; }
  const started = new Date();
  killStaleFixtures();
  const sampler = new Sampler();
  await sleep(400);
  // TEST_CONFIRM=session：按坐标点一个**没有标签**的控件会走不可逆操作确认闸
  // （README：读不到标签一律按需要确认处理），无人应答时 60s 后按拒绝处理，
  // 而客户端 40s 就超时了——那会把「这一格慢」变成「这一格 throw」。
  const c0 = startClient({ AGENT_ON_MAC_TEST_CONFIRM: "session" });
  // 慢调用要当场说出是哪一个工具慢。第一版只看得到「这一格 40 秒」，
  // 查一格慢在哪要重跑三次。
  const c = {
    ...c0,
    tool: async (n, a) => { const t = Date.now(); try { return await c0.tool(n, a); } finally { const d = Date.now() - t; if (d > 3000) console.log(`      [slow] ${n} ${d}ms ${JSON.stringify(a).slice(0, 120)}`); } },
    toolErr: async (n, a) => { const t = Date.now(); try { return await c0.toolErr(n, a); } finally { const d = Date.now() - t; if (d > 3000) console.log(`      [slow] ${n} ${d}ms ${JSON.stringify(a).slice(0, 120)}`); } },
  };
  await c.rpc("initialize", { protocolVersion: "2024-11-05" });
  const health = await c.tool("desktop_app", { op: "status" });
  if (!health.axTrusted) {
    console.log("SKIP 整轮：没有 Accessibility 授权，什么都测不了。");
    sampler.stop(); c0.kill(); process.exit(0);
  }
  console.log(
    `backgroundPointer=${JSON.stringify(health.backgroundPointer)} frontGuard=${JSON.stringify(health.frontGuard)}`
  );

  const out = {};
  const ids = Object.keys(FIXTURES).filter((id) => !ONLY || ONLY.split(",").includes(id));
  for (const id of ids) {
    await runStack(c, sampler, id, FIXTURES[id], out);
    await restoreBaselineFront(sampler);
  }
  // electron 的进程留到两个栈都跑完才收
  const epid = out["electron-cdp"]?.meta?.pid;
  if (epid) await killPid(epid, "electron");

  const probe = {};
  // `--only=` 也要能选到只读的那几栈（原来它们只在整轮里跑，于是 `--only=flutter`
  // 什么都不跑，还把一份空结果写成了文档）。
  const wantReadonly = READONLY.filter((e) => !ONLY || ONLY.split(",").includes(e.id));
  for (const e of wantReadonly) await runReadonly(c, sampler, e, out);
  if (!ONLY) await keyboardProbe(probe);

  sampler.stop();
  await sleep(200);
  const payload = {
    date: started.toISOString(),
    machine: { os: execSync("sw_vers -productVersion").toString().trim(), arch: process.arch },
    health: { backgroundPointer: health.backgroundPointer, frontGuard: health.frontGuard },
    baselineFront: sampler.baselineName,
    samplerEvents: sampler.events.length,
    keyboardProbe: probe.keyboardProbe,
    stacks: out,
  };
  // 部分跑（`--only=`）**不能**写那份带日期的结果，也不能重写文档：它只跑了几格，
  // 而 `writeMarkdown()` 是照最新那份 JSON 整篇重写的——一次 `--only=flutter` 就把
  // 整张矩阵表清成了空表（实测，2026-09-06）。部分跑写到自己的文件里，文档不动。
  const partial = !!ONLY;
  const file = join(
    RESULTS,
    partial
      ? `matrix-partial-${ONLY.replace(/[^a-z0-9-]+/gi, "_")}-${started.toISOString().slice(0, 10)}.json`
      : `matrix-${started.toISOString().slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(payload, null, 2));
  console.log(`\n原始数据 → ${file}`);
  c0.kill();
  printSummary(payload);
  if (partial) {
    console.log(`（--only=${ONLY} 是部分跑：docs/MATRIX.md 没有改写。整轮跑完之后它才更新。）`);
  } else {
    writeMarkdown();
  }
  process.exit(0);
}

function latestJson() {
  // 守卫那份也叫 matrix-guard-*.json，排序后排在后面——不排掉它，--md 会拿守卫的
  // 结果当矩阵读，然后崩在 p.stacks 上。
  const files = readdirSync(RESULTS)
    .filter((f) => f.startsWith("matrix-") && !f.startsWith("matrix-guard-")
      && !f.startsWith("matrix-partial-") && f.endsWith(".json"))
    .sort();
  if (!files.length) return null;
  return JSON.parse(readFileSync(join(RESULTS, files[files.length - 1]), "utf8"));
}

function printSummary(p) {
  let total = 0, ok = 0, zeroFlip = 0;
  for (const s of Object.values(p.stacks)) {
    for (const cellv of Object.values(s.cells || {})) {
      total++;
      if (cellv.ok) ok++;
      if ((cellv.front?.awayFromBaselineMs ?? 0) === 0) zeroFlip++;
    }
  }
  console.log(`\n共 ${total} 格：通过 ${ok}（${((ok / total) * 100).toFixed(0)}%），` +
    `前台全程没离开用户那个应用的 ${zeroFlip}（${((zeroFlip / total) * 100).toFixed(0)}%）`);
}

function writeMarkdown() {
  const p = latestJson();
  if (!p) { console.log("没有结果文件，先跑一次 node test/matrix.mjs"); return; }
  const rowLabel = Object.fromEntries(ROWS);
  const stackIds = Object.keys(p.stacks);
  const L = [];
  L.push(`# 技术栈 × 交互类型 矩阵实测（${p.date.slice(0, 10)}，本机 macOS ${p.machine.os}）`);
  L.push("");
  L.push("每格四件事：**走的通道 / 耗时 ms / 前台翻转 / 光标动没动**。");
  L.push("前台由一根 1ms 采样器（`test/fixture/mxsampler.swift`，问 SkyLight 的 `SLPSGetFrontProcess`）");
  L.push("旁观整轮，按时间戳把翻转归到某一格；翻转那一栏写的是**翻到了哪个应用、离开多少毫秒**。");
  L.push("断言一律回读 fixture 自己写出来的 `status:` / `count:` 文本，不看截图。");
  L.push("原始数据：`test/results/matrix-<date>.json`（每格都能从那里复现）。");
  L.push("");
  L.push(`采样基线前台：\`${p.baselineFront}\`；采样器共记录 ${p.samplerEvents} 条变化。`);
  L.push(`\`backgroundPointer\`=${JSON.stringify(p.health.backgroundPointer)}，\`frontGuard\`=${JSON.stringify(p.health.frontGuard)}。`);
  L.push("");
  L.push("## 各栈的 fixture");
  L.push("");
  L.push("| 栈 | 说明 | 进程 | 备注 |");
  L.push("|---|---|---|---|");
  for (const id of stackIds) {
    const s = p.stacks[id];
    if (!s || !s.meta) { L.push(`| \`${id}\` | — | — | （没有记录） |`); continue; }
    const notes = s.skipped ? `**整栈跳过**：${s.skipped}` :
      (s.meta.error ? `**起不来**：${s.meta.error}` :
        [s.meta.startupMs != null ? `起来到能读 ${s.meta.startupMs}ms` : "",
         s.meta.cdpPort ? `CDP 端口 ${s.meta.cdpPort}（${s.meta.cdpReadyMs}ms 就绪）` : "",
         s.meta.held ? `托管：${s.meta.held}` : "",
         s.meta.provokeStatus ? `挑衅开关回读 ${s.meta.provokeStatus}` : "",
         s.meta.tookForeground != null ? `启动自激活=${s.meta.tookForeground}` : "",
         s.meta.readonly ? `只读：${s.meta.app}` : ""].filter(Boolean).join("；") || "—");
    L.push(`| \`${id}\` | ${s.meta.label} | ${s.meta.pid ?? "—"} | ${notes} |`);
  }
  L.push("");
  L.push("## 矩阵");
  L.push("");
  const cols = stackIds.filter((id) => p.stacks[id]?.cells && Object.keys(p.stacks[id].cells).length);
  L.push("| 交互 | " + cols.map((c) => `\`${c}\``).join(" | ") + " |");
  L.push("|---|" + cols.map(() => "---").join("|") + "|");
  const allRows = [...ROWS.map(([k]) => k), ...PROVOKE_ROWS.map((r) => "provoke:" + r), ...PROVOKE_ROWS.map((r) => "hold+provoke:" + r)];
  for (const r of allRows) {
    const cellsOut = cols.map((id) => {
      const v = p.stacks[id].cells?.[r];
      if (!v) return "—";
      const f = v.front || {};
      const flip = f.awayFromBaselineMs
        ? `**离开 ${f.awayFromBaselineMs}ms → ${f.flipTo.join("/") || "?"}（翻 ${f.flips} 次）**`
        : (f.flips ? `翻 ${f.flips} 次但没离开基线` : "0");
      return `${v.ok ? "✅" : "❌"} ${v.channel} · ${v.ms}ms · 前台${flip} · 光标${f.cursorMoved ? "**动**" : "0"}`;
    });
    const base = r.replace(/^(hold\+)?provoke:/, "");
    const label = r.startsWith("hold+provoke:") ? `挑衅+托管：${rowLabel[base] || base}`
      : r.startsWith("provoke:") ? `挑衅开着（未托管）：${rowLabel[base] || base}`
      : (rowLabel[r] || r);
    L.push(`| ${label} | ${cellsOut.join(" | ")} |`);
  }
  L.push("");
  if (p.keyboardProbe) {
    L.push("## 用户的键盘有没有被吞");
    L.push("");
    if (p.keyboardProbe.skipped) {
      L.push(`**这一轮跳过**：${p.keyboardProbe.skipped}。跳过不是绿——这条什么都没验证。`);
      L.push("（探针只在机器空闲时才注键，而且注的是 F16：本机没有应用绑它。本机记忆里有两条");
      L.push("「跑测泄露的按键被当成用户拒绝」的账，所以这条闸不放宽。）");
    } else {
      const k = p.keyboardProbe;
      L.push(`前台是 \`${k.front}\`：注入 ${k.posted} 发 F16，只听 tap 收到 ${k.arrivedEvents} 个事件 → ` +
        (k.ok ? "**没有被吞**" : "**有丢失**"));
    }
    L.push("");
  }
  // 前台守卫的小表由 test/matrix-guard.mjs 单独跑，有就接进来。
  const gfiles = readdirSync(RESULTS).filter((f) => f.startsWith("matrix-guard-") && f.endsWith(".json")).sort();
  if (gfiles.length) {
    const g = JSON.parse(readFileSync(join(RESULTS, gfiles[gfiles.length - 1]), "utf8"));
    L.push("## 前台守卫单测（`node test/matrix-guard.mjs`）");
    L.push("");
    L.push("矩阵里「挑衅」那两轮只回答了「动作还做不做得成」。守卫本身的三个问题另测：");
    L.push("");
    L.push("| 场景 | 采样器看到的翻转 | 还回次数 | 每次离开多少 ms | 结束时前台 | helper 自己怎么说 |");
    L.push("|---|---|---|---|---|---|");
    for (const [id, v] of Object.entries(g.cases || {})) {
      const lock = (v.sessionStatus?.locks || [])[0] || {};
      const ms = v.restores.map((r) => r.awayMs);
      const msTxt = ms.length ? `${Math.min(...ms)}–${Math.max(...ms)}（${ms.slice(0, 6).join("/")}${ms.length > 6 ? "…" : ""}）` : "—";
      L.push(`| \`${id}\`<br>${v.note} | ${v.flips} | ${v.restores.length} | ${msTxt} | ${v.stillAway ?? "基线（" + v.baseName + "）"} | ${(lock.focusEvents || []).slice(0, 2).map((e) => "`" + e + "`").join("<br>") || "—"} |`);
    }
    L.push("");
  }
  L.push("## 自动汇总：走不通的、抢了前台的、最慢的");
  L.push("");
  const misses = [];
  for (const id of cols) {
    for (const [r, v] of Object.entries(p.stacks[id].cells)) {
      if (!v.ok) misses.push({ id, r, v });
    }
  }
  const slow = [];
  for (const id of cols) {
    for (const [r, v] of Object.entries(p.stacks[id].cells)) slow.push({ id, r, v });
  }
  slow.sort((a, b) => b.v.ms - a.v.ms);
  const flipped = slow.filter((x) => (x.v.front?.awayFromBaselineMs ?? 0) > 0)
    .sort((a, b) => b.v.front.awayFromBaselineMs - a.v.front.awayFromBaselineMs);
  L.push("### 走不通的格");
  L.push("");
  if (!misses.length) L.push("没有。");
  for (const m of misses) L.push(`- \`${m.id}\` / **${rowLabel[m.r.replace(/^(hold\+)?provoke:/, "")] || m.r}**（${m.v.channel}，${m.v.ms}ms）：${m.v.detail || "无详情"}`);
  L.push("");
  L.push("### 走通了但抢了前台的格");
  L.push("");
  if (!flipped.length) L.push("没有——所有跑到的格，采样器一次翻转都没看见。");
  for (const m of flipped.slice(0, 20)) {
    L.push(`- \`${m.id}\` / **${m.r}**：这一格里前台有 ${m.v.front.awayFromBaselineMs}ms 不在基线上（${m.v.front.flipTo.join("/") || "?"}），翻 ${m.v.front.flips} 次，最长连续 ${m.v.front.longestAwayMs}ms，Space 变化 ${m.v.front.spaceChanges} 次`);
  }
  L.push("");
  L.push("### 最慢的十格");
  L.push("");
  for (const m of slow.slice(0, 10)) {
    L.push(`- ${m.v.ms}ms — \`${m.id}\` / **${rowLabel[m.r.replace(/^(hold\+)?provoke:/, "")] || m.r}**（${m.v.channel}${m.v.ok ? "" : "，而且没成"}）`);
  }
  L.push("");
  // 手写的结论放在 docs/MATRIX-notes.md，生成器只把它接到后面——否则每重跑一次
  // 就把人写的那部分冲掉了。
  const notes = join(ROOT, "docs", "MATRIX-notes.md");
  if (existsSync(notes)) {
    L.push("");
    L.push(readFileSync(notes, "utf8").trimEnd());
    L.push("");
  }
  writeFileSync(join(ROOT, "docs", "MATRIX.md"), L.join("\n") + "\n");
  console.log(`表 → docs/MATRIX.md`);
}

await main();
