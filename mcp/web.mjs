// 应用对象通道：Electron 应用的渲染进程，走 Chrome DevTools Protocol。
//
// 和 agent-in-chrome 是同一条路（那边经扩展、这边直连 WebSocket），所以工具面也照它的
// 样子：targets / eval / read（带 ref 的可交互元素表）/ click / drag / type / key / wait /
// screenshot。
// 与桌面那几档的差别只有一件事：它**完全不经过界面**——不读 AX 树、不投事件到窗口、
// 截图不走屏幕录制，也就没有前台可抢（docs/NO-FOREGROUND-ROUTES.md 实验二与「已实现」）。
//
// 端口只在启动时能给，所以这条通道只对 agent 自己用 desktop_app{open} 拉起的进程存在。
// 每一步动手前都先向 helper 查 `cdp_port`：查得到才连，查不到就是 cdp_unavailable；
// 那次查询走 helper 的 resolveApp，闸就挂在那儿。`op` 一并传过去，helper 按它把这一步
// 归到对应的闸门档（click/type/key/eval 是写操作，type/key/eval 还算文本注入），所以
// 应用同意、用户接管、别家托管、终端档拒绝对这条通道和别的通道是同一套——见
// helper/main.swift 的 cmdCdpPort。drag 报成 click，read / targets / wait / screenshot 只过
// 应用同意闸。
// `op:"click"` 还要多过一道：删除类确认。它走**两段**——先按只读那一档拿端口，读出目标
// 在页面里的可见文字，再带着那串文字按 click 那一档过一次闸，于是 helper 用和 AX 通道
// 完全相同的词表判「这是不是一次删除」。原来这条通道上点一个写着「删除」的按钮不弹确认，
// 而点同一个按钮的原生版本会弹（审计 A-7）。
//
// 一个 pid 只绑一张页面：第一次动手挑中的 target id 记下来，之后按 id 找回去，不再取
// 「第一个 page」——应用自己弹一扇新窗口就会把它挤下去（缺陷 4）。
//
// 零依赖：WebSocket 用 Node 22 的内置实现。

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/// DevTools 的 HTTP 端点在进程起来之后还要一会儿才监听；open 返回时通常还没好。
const DEVTOOLS_READY_MS = 10_000;
/// 单条 CDP 命令的上限。截图在被遮挡时曾经无限挂住（实验二，已由启动参数解决），
/// 这个上限是它再挂住时的兜底，不是常态。
const CDP_CALL_MS = 15_000;
const DEFAULT_MAX_ELEMENTS = 150;
const DEFAULT_MAX_TEXT = 4000;

// ------------------------------------------------------------- connections

/** 一个 target 一条连接；按 webSocketDebuggerUrl 缓存，断了就从表里掉。 */
const conns = new Map();

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    /// CDP 的事件（Runtime.bindingCalled 那类）没有 id；op:"wait" 靠它被唤醒。
    this.listeners = new Set();
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.method) {
        for (const fn of this.listeners) {
          try { fn(m); } catch {}
        }
        return;
      }
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`cdp_error: ${m.error.message || JSON.stringify(m.error)}`));
      else p.resolve(m.result);
    };
    ws.onclose = () => this.fail("cdp_disconnected: the page went away (reloaded, closed, or the app quit)");
    ws.onerror = () => this.fail("cdp_disconnected: websocket error");
  }
  /// 订阅事件，返回取消订阅的函数。
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  fail(msg) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(msg));
    }
    this.pending.clear();
    for (const [k, c] of conns) if (c === this) conns.delete(k);
  }
  /// `budgetMs` 只在调用方明确要一个更短的上限时才传。组合键那条路要的就是它：
  /// 端点被模态占住时，等满 15 秒再去查模态窗，等于让调用方对着一个已经知道答案的
  /// 现场干等——1.5 秒足够分出「慢」和「挂住」（实测挂住时是永远不答，不是慢）。
  send(method, params = {}, budgetMs = CDP_CALL_MS) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(
          `cdp_timeout: ${method} did not answer within ${budgetMs}ms. Measured cause for this shape ` +
            "of hang: the app put up a modal panel (NSAlert / runModal) on its main thread, which is where " +
            "the DevTools endpoint lives — /json stops answering too. Look with desktop_app {op:\"windows\"} " +
            "and dismiss it with desktop_input keys:[\"escape\"] (per-app, not through CDP); the endpoint " +
            "came back immediately when that was tried."
        ));
      }, budgetMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function connect(url) {
  const cached = conns.get(url);
  if (cached && cached.ws.readyState === WebSocket.OPEN) return cached;
  const ws = new WebSocket(url);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error(`cdp_connect_failed: could not open ${url}`));
  });
  const c = new Conn(ws);
  conns.set(url, c);
  return c;
}

/// 单次 `/json` 请求的上限。**必须有**：端点被模态占住时 TCP 连接照样被内核的 accept
/// 队列收下，只是永远没有回应，于是没有超时的 `fetch` **永不 settle**——下面那个 while
/// 的 deadline 一次都不会被复查，整条 desktop_web 调用挂到 MCP 那一层的 40 s 才断，
/// 报出来是「rpc timeout」，看不出是应用弹了框（实测，2026-09-06）。
const JSON_PROBE_MS = 1500;

/** /json 列表，等到端点就绪为止（进程刚起来时会连接被拒几百毫秒到几秒）。 */
async function listTargets(port, deadlineMs = DEVTOOLS_READY_MS) {
  const deadline = Date.now() + deadlineMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(JSON_PROBE_MS) });
      if (r.ok) return await r.json();
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `cdp_connect_failed: no DevTools endpoint on 127.0.0.1:${port} after ${deadlineMs}ms ` +
      `(${lastErr?.message || "?"}) — the app may still be starting, or it exited. If it was quit and ` +
      "reopened by the user, that instance has no port: CDP only reaches processes this agent launched. " +
      "The other measured cause is a MODAL PANEL: it holds the app's main thread, where the endpoint " +
      "lives, so /json stops answering while the process is perfectly alive — pass dismiss:true (one " +
      "Escape aimed at this pid, never system-wide) or desktop_input keys:[\"escape\"]."
  );
}

// ------------------------------------------------------------------ targets
//
// 一个 pid 一条绑定：第一次动手时挑中的 target id 记下来，之后**按 id 找回同一张页面**，
// 不再「取第一个 page」。为什么必须这样：应用自己弹一扇新窗口（Electron 的
// BrowserWindow、一个 OAuth 弹窗、一个更新提示）就会在 /json/list 里排到前面，
// 而按「第一个 page」挑的话，read 会返回 0 个元素、click 会 no_match——听起来像页面变了，
// 其实是**换了一张页面**（docs/MATRIX-notes.md 第六节缺陷 4）。
//
// 绑定的那张不在了（关掉、导航成了另一个 target），不猜：回 target_changed 并把候选列成
// 一张表，让调用方用 `target` 显式选。宁拒不猜。
const bound = new Map(); // pid -> { id, title, url }

const brief = (t) => ({ id: t.id, type: t.type, title: t.title, url: (t.url || "").slice(0, 200) });

function targetChanged(pid, was, pages) {
  const list = pages.map((t) => `  ${t.id} — ${JSON.stringify(t.title || "")} ${(t.url || "").slice(0, 120)}`).join("\n");
  const e = new Error(
    `target_changed: the page this pid was bound to (${was.id}${was.title ? ` — ${JSON.stringify(was.title)}` : ""}) ` +
      `is gone; the app now exposes ${pages.length} page target(s). Nothing was done — pick one explicitly with ` +
      `\`target\` (an id, or a title/url substring) and that becomes the new binding:\n${list}`
  );
  e.candidates = pages.map(brief);
  return e;
}

/**
 * 解析这一步该对哪张页面动手。返回 `{ t, all, pages, followed, rebound }`：
 * `followed` 为真表示绑定的那张已经不是列表里的第一张了——也就是应用刚开了新窗口，
 * 我们按 id 跟了回去。这个事实每次都带回给调用方，不让它静默。
 */
async function pickTarget(port, pid, want) {
  const all = await listTargets(port);
  const pages = all.filter((x) => x.type === "page");
  let t, rebound = false, followed = false;
  if (want) {
    const w = String(want);
    t =
      all.find((x) => x.id === w) ||
      all.find((x) => (x.title || "").includes(w) || (x.url || "").includes(w));
    if (!t) {
      const list = pages.map((x) => `  ${x.id} — ${JSON.stringify(x.title || "")} ${(x.url || "").slice(0, 120)}`).join("\n");
      throw new Error(
        `no_match: no target with id/title/url matching "${w}"; this app has ${pages.length} page target(s):\n${list}`
      );
    }
    rebound = !(bound.get(pid)?.id === t.id);
  } else {
    const was = bound.get(pid);
    if (was) {
      t = all.find((x) => x.id === was.id);
      if (!t) throw targetChanged(pid, was, pages);
      followed = pages.length > 1 && pages[0].id !== t.id;
    } else {
      t = pages[0] || all[0];
      if (!t) throw new Error("cdp_connect_failed: the app exposes no targets yet");
    }
  }
  if (!t.webSocketDebuggerUrl) {
    throw new Error(`cdp_connect_failed: target ${t.id} has no webSocketDebuggerUrl (already attached by DevTools?)`);
  }
  bound.set(pid, { id: t.id, title: t.title, url: t.url });
  return { t, all, pages, followed, rebound };
}

// -------------------------------------------------------------- page scripts

/** 在页面里求值并把 JSON 值带回；页面抛的异常原样带出（那是页面在说话，标 _fromApp）。 */
async function evaluate(conn, expression, awaitPromise = true) {
  const r = await conn.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    const msg = d.exception?.description || d.text || "exception";
    throw new Error(`eval_exception: ${String(msg).slice(0, 500)}`);
  }
  return r.result;
}

/** 把一段以 `(args)=>{...}` 写的函数带着参数送进页面。 */
function call(conn, fn, args = {}) {
  return evaluate(conn, `(${fn})(${JSON.stringify(args)})`);
}

// ref 表活在页面里（window.__aomWeb）：ref 绑定元素本身，滚动、点击都不会让它失效；
// 页面重载它才没了，那时按 ref 找会得到 stale_ref。同 agent-in-chrome 的约定。
const READ_FN = `(a) => {
  const S = window.__aomWeb || (window.__aomWeb = { n: 0, byEl: new WeakMap(), byRef: new Map() });
  const SEL = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],' +
    '[role="textbox"],[role="searchbox"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],' +
    '[role="tab"],[role="checkbox"],[role="radio"],[role="switch"],[role="option"],[role="combobox"],' +
    '[role="slider"],[role="treeitem"],[role="listbox"] > *,[contenteditable=""],[contenteditable="true"],' +
    '[tabindex]:not([tabindex="-1"]),[aria-label],[onclick]';
  const root = a.container ? document.querySelector(a.container) : document;
  if (!root) return { error: "no_match: container " + a.container + " not found" };
  const vw = innerWidth, vh = innerHeight;
  const clean = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const nameOf = (el) => {
    let n = el.getAttribute("aria-label");
    if (!n && el.getAttribute("aria-labelledby")) {
      n = el.getAttribute("aria-labelledby").split(/\\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
    }
    if (!n && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
      n = el.placeholder || (el.labels && el.labels[0] && el.labels[0].innerText) || "";
    }
    if (!n) n = el.querySelector("img[alt]")?.getAttribute("alt") || "";
    if (!n) n = el.title || "";
    if (!n) n = el.innerText || el.textContent || "";
    return clean(n).slice(0, 80);
  };
  const roleOf = (el) => {
    const r = el.getAttribute("role");
    if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === "a") return "link";
    if (t === "input") return el.type === "text" || !el.type ? "textbox" : el.type;
    if (t === "textarea" || el.isContentEditable) return "textbox";
    if (t === "select") return "combobox";
    if (t === "summary") return "button";
    return t;
  };
  const elements = [];
  let total = 0, offscreen = 0;
  const seen = new Set();
  for (const el of root.querySelectorAll(SEL)) {
    if (seen.has(el)) continue;
    seen.add(el);
    // 一个只带 aria-label 的容器，里面若已有真正的控件，就不单列它——列了只会多一行同名同框
    if (!el.matches('a,button,input,select,textarea,summary,[role],[contenteditable],[tabindex]') && el.querySelector(SEL)) continue;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) { offscreen++; continue; }
    total++;
    if (elements.length >= a.max) continue;
    let ref = S.byEl.get(el);
    if (!ref) { ref = "ref_" + (++S.n); S.byEl.set(el, ref); S.byRef.set(ref, el); }
    const row = { ref, role: roleOf(el), name: nameOf(el),
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    if (!row.name) delete row.name;
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.type !== "password" && el.value) row.value = clean(el.value).slice(0, 80);
    if (el.disabled || el.getAttribute("aria-disabled") === "true") row.disabled = true;
    if (el.checked === true || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-selected") === "true") row.checked = true;
    elements.push(row);
  }
  const out = { title: document.title, url: location.href, elements, total, viewport: [vw, vh] };
  if (offscreen) out.offscreen = offscreen;
  if (total > elements.length) out.truncated = true;
  if (a.maxText > 0) {
    const text = clean(document.body ? document.body.innerText : "");
    out.text = text.slice(0, a.maxText);
    if (text.length > a.maxText) out.textTotal = text.length;
  }
  return out;
}`;

/** 解析 ref / selector 成一个元素，滚进视口，报中心点与遮挡情况。 */
const RESOLVE_FN = `(a) => {
  let el = null, matchCount = 0;
  if (a.ref) {
    const S = window.__aomWeb;
    el = S && S.byRef.get(a.ref);
    if (!el || !el.isConnected) return { error: "stale_ref: " + a.ref + " is from an earlier read (or the page reloaded); call op:\\"read\\" again" };
  } else if (a.selector) {
    let list;
    try { list = [...document.querySelectorAll(a.selector)]; } catch (e) { return { error: "bad_selector: " + e.message }; }
    matchCount = list.length;
    el = list.find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || null;
    if (!el) return { error: "no_match: nothing visible matches " + a.selector };
  } else return { error: "need ref or selector" };
  let r = el.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) {
    el.scrollIntoView({ block: "center", inline: "center" });
    r = el.getBoundingClientRect();
  }
  const x = r.x + r.width / 2, y = r.y + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  const desc = (e) => e ? e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\\s+/).slice(0, 2).join(".") : "") : "nothing";
  const out = { x, y, tag: desc(el), matchCount };
  if (!(hit === el || el.contains(hit))) out.occludedBy = desc(hit);
  if (el.disabled) out.disabled = true;
  return out;
}`;

const DOM_CLICK_FN = `(a) => { const S = window.__aomWeb; const el = a.ref ? S && S.byRef.get(a.ref) : document.querySelector(a.selector); if (!el) return false; el.click(); return true; }`;

/// 点击目标身上「一个人会读到的那几行字」。
///
/// 删除类确认闸判的是控件的标签（helper 的 labelIsDestructive）。AX 那条通道里标签就在
/// 元素上；CDP 这条通道里标签在 DOM 上，helper 拿不到——这是审计 A-7 那个洞：经 CDP 点
/// 一个写着「删除」的按钮不弹确认，经 AX 点同一个按钮弹。这个函数把候选文字读出来，
/// 由调用方随 cdp_port 一起送给 helper，helper 用**同一份词表、同一道闸**判。
///
/// 读哪些：可见文本（innerText，按钮/链接的字面）、aria-label、title、value（<input
/// type=button|submit> 的字面就在 value 上）、alt（图标按钮）。
/// 读到哪一层：命中的元素本身，以及它最近的一个**动作型**祖先（button / a / [role=button] /
/// [role=menuitem] / [role=link] / summary / label 里的 input）——网页里「删除」两个字常常
/// 在按钮内部的一个 <span> 上，只读命中元素会漏掉。往上最多两层，不往整页爬。
/// 每条截到 64 字符：一段正文不是按钮标签，helper 那边对 >48 字符的候选本来就不认。
const LABEL_FN = `(a) => {
  const S = window.__aomWeb;
  let el = null;
  if (a.ref) el = S && S.byRef.get(a.ref);
  else if (a.selector) { try { el = document.querySelector(a.selector); } catch (e) { el = null; } }
  else if (a.x != null && a.y != null) el = document.elementFromPoint(a.x, a.y);
  if (!el) return { labels: [] };
  const ACTIONABLE = 'button,a,summary,[role=button],[role=link],[role=menuitem],[role=tab],input[type=button],input[type=submit],input[type=reset]';
  const nodes = [el];
  let up = el, hops = 0;
  while (up && hops < 2) { up = up.parentElement; hops++; if (up && up.matches && up.matches(ACTIONABLE)) { nodes.push(up); break; } }
  const out = [];
  for (const n of nodes) {
    for (const s of [n.innerText, n.getAttribute && n.getAttribute('aria-label'), n.getAttribute && n.getAttribute('title'), n.value, n.getAttribute && n.getAttribute('alt')]) {
      if (typeof s !== 'string') continue;
      const t = s.replace(/\\s+/g, ' ').trim();
      if (t && t.length <= 64 && !out.includes(t)) out.push(t);
    }
  }
  return { labels: out.slice(0, 8), tag: el.tagName ? el.tagName.toLowerCase() : '' };
}`;

// op:"wait" 的页内半边：装一个 MutationObserver，条件成立时经 Runtime.addBinding 装的
// 那个函数把消息推回来——**不是**我们这边每 80ms 读一次页面。AX 侧的 until 靠
// AXObserver 通知，这条通道靠 MutationObserver + binding，语义对齐。
//
// 还留了一条 1s 的页内兜底轮询：DOM 没变但条件成立的情形是真的（canvas 重绘、
// 元素只改了 computed style、iframe 里的变化），那时 wokeOn 会如实报 "poll"，
// 而不是假装是通知叫醒的。轮询也在页内，所以两条路都只有一次跨进程往返。
const WAIT_FN = `(a) => {
  const prev = window.__aomWait;
  if (prev) { try { prev.stop(); } catch {} }
  const hit = () => {
    if (a.selector) {
      const list = [...document.querySelectorAll(a.selector)].filter((e) => {
        const r = e.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        if (!a.text) return true;
        return ((e.innerText || e.value || e.textContent || "") + "").includes(a.text);
      });
      return a.state === "gone" ? list.length === 0 : list.length > 0;
    }
    const body = document.body ? document.body.innerText || "" : "";
    return a.state === "gone" ? !body.includes(a.text) : body.includes(a.text);
  };
  let checks = 0, done = false;
  const S = { obs: null, timer: null, stop: null };
  const fire = (via) => {
    if (done) return;
    done = true;
    S.stop();
    try { window[a.binding](JSON.stringify({ via, checks, t: Date.now() })); } catch (e) {}
  };
  S.stop = () => {
    if (S.obs) { try { S.obs.disconnect(); } catch {} S.obs = null; }
    if (S.timer) { clearInterval(S.timer); S.timer = null; }
    if (window.__aomWait === S) delete window.__aomWait;
  };
  window.__aomWait = S;
  checks++;
  if (hit()) { done = true; S.stop(); return { immediate: true, checks }; }
  S.obs = new MutationObserver(() => { checks++; if (hit()) fire("notification"); });
  S.obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  S.timer = setInterval(() => { checks++; if (hit()) fire("poll"); }, a.pollMs);
  return { immediate: false, checks };
}`;

const WAIT_STOP_FN = `() => { const S = window.__aomWait; if (S) { try { S.stop(); } catch {} } return true; }`;

// --------------------------------------------------------------- keyboard

// key/code/keyCode 三元组照 agent-in-chrome 的表（那边源自 Playwright 的 US 布局），
// 不自己现编：Escape 缺了 code 或 keyCode，Electron 渲染进程收得到 keydown 却匹配不上
// 快捷键。
const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9, text: "\t" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};
const PUNCT = {
  "`": ["Backquote", 192], "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221], "\\": ["Backslash", 220], ";": ["Semicolon", 186], "'": ["Quote", 222],
  ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191],
};
function keySpec(key) {
  const k = String(key);
  const alias = { esc: "Escape", return: "Enter", enter: "Enter", tab: "Tab", space: "Space",
    up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
    backspace: "Backspace", delete: "Delete", escape: "Escape" }[k.toLowerCase()];
  if (KEYS[alias || k]) return KEYS[alias || k];
  if (/^F([1-9]|1[0-2])$/.test(k)) return { key: k, code: k, keyCode: 111 + Number(k.slice(1)) };
  if (k.length !== 1) return null;
  if (/[a-z]/.test(k)) return { key: k, code: `Key${k.toUpperCase()}`, keyCode: k.toUpperCase().charCodeAt(0), text: k };
  if (/[A-Z]/.test(k)) return { key: k, code: `Key${k}`, keyCode: k.charCodeAt(0), text: k, shift: true };
  if (/[0-9]/.test(k)) return { key: k, code: `Digit${k}`, keyCode: k.charCodeAt(0), text: k };
  if (PUNCT[k]) return { key: k, code: PUNCT[k][0], keyCode: PUNCT[k][1], text: k };
  return null;
}
const MODS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const modMask = (list = []) => list.reduce((m, k) => m | (MODS[String(k).toLowerCase()] || 0), 0);

/// 组合键投出去之后，端点还答不答的判据时限。挂住时是**永远不答**（实测 keyUp 与其后
/// 的 evaluate 各等满 3 s、/json 2 s 无应答），所以这个数只需要大过一次正常往返；
/// 正常的组合键在同一台机器上 0–6 ms 就回来了。
const MODAL_PROBE_MS = 1500;

async function pressKey(conn, key, modifiers = [], ctx = null) {
  let spec = keySpec(key);
  if (!spec) {
    throw new Error(
      `unknown key "${key}": use a key name (Enter, Escape, Tab, ArrowDown, F5 …) or a single character`
    );
  }
  let mods = modMask(modifiers);
  if (spec.shift) mods |= 8;
  // shift + 小写字母：页面看到的 key 应是大写（键盘上就是这样），code/keyCode 不变
  if (mods & 8 && /^[a-z]$/.test(spec.key)) spec = { ...spec, key: spec.key.toUpperCase(), text: spec.key.toUpperCase() };
  // Cmd / Ctrl 组合：根因这一轮量出来了，处理也随之分成两半。
  //
  // 量到的是什么（2026-09-05，Obsidian 1.13.7，窗口不在前台）：裸的 meta+a keyDown 之后
  // 端点不再应答，`sample <pid> 2` 的主线程栈是
  //   -[NSMenu performKeyEquivalent:] → -[NSMenuItem _corePerformAction] → sendAction
  //   → （应用自己的 JS）→ -[NSAlert runModal] → -[NSApplication _doModalLoop:]
  // 也就是说**不是 CDP 挂了，是应用弹了一扇模态窗**：那一发键走了 AppKit 的菜单快捷键
  // 匹配，命中的菜单项开了一个 NSAlert，模态 run loop 把主线程占住，主线程上的 DevTools
  // 端点（连 /json 一起）就此不答。CGWindowList 在同一时刻多出一扇 260×232 的无名窗口。
  // A/B：同一发键对 test/fixture/electron 和 draw.io **不挂**（keyDown 1–3ms，之后 eval
  // 照常）——所以这不是 Electron 通病，是「这个应用的这个菜单项会弹模态」。
  // 救得回来：按 pid 投一发 Escape（desktop_input，不经 CDP）之后端点当场恢复、窗口数
  // 从 2 回到 1。
  //
  // 一半修好了：macOS 的编辑命令（全选/复制/粘贴/剪切/撤销/重做）改用
  // Input.dispatchKeyEvent 的 `commands`——实测同一台机器同一个 Obsidian，带 commands 的
  // meta+a 不弹窗、端点照常应答。另一半（cmd+p、cmd+s 这类落到应用自己菜单项上的）仍然
  // 拒发：谁也不知道那一项背后是不是一个模态框。
  const editCommand = (() => {
    if (!(mods & 6) || spec.key.length !== 1) return null;
    const ch = spec.key.toLowerCase();
    if (ch === "z") return mods & 8 ? "redo" : "undo";
    return { a: "selectAll", c: "copy", v: "paste", x: "cut" }[ch] || null;
  })();
  if (mods & 6 && !editCommand) {
    // 非编辑命令的组合键：**投出去**，然后按结果分岔。
    //
    // 上一版是一律拒发，理由是「没有办法事先知道哪个菜单项后面是模态框」。事先确实
    // 不知道，可**事后当场知道**：模态立起来时应用主线程停在 -[NSApplication
    // _doModalLoop:]，DevTools 端点（同一条主线程）连 /json 都不答，而 **AX 照常应答**
    // ——实测同一时刻 `windows` 3–4 ms、`read_window` 18–26 ms，读回的正是那扇框，
    // 带 modal:true / subrole:AXDialog、正文和按钮
    // （docs/experiments/cdp/20260906-modal.mjs）。所以这条路改成：投 → 若 ≤1.5 s 内
    // 端点不应答，就**按 pid 用 AX** 去看有没有新立起来的模态窗，有就把框上的字、
    // 按钮、以及「端点挂住了」这个事实一起报出来。
    //
    // 收框这一步**只在调用方显式 dismiss:true 时**才做：替人按掉一扇他没看见的对话框
    // 是一个要由调用方承担的决定，不是这条通道的默认。收的时候走的是**按 pid 的事件
    // 记录路径**（helper 的 key 命令 → CGEventPostToPid），绝不是系统级注入。
    if (!ctx?.helperCall || !ctx?.pid) {
      throw new Error(
        `key_refused: ${key} with ${modifiers.join("+")} needs the per-app fallback path, which this ` +
          "call has no route to (no helper handle). Use desktop_input keys:[\"cmd+…\"]."
      );
    }
    const combo = {
      key: spec.key, code: spec.code, modifiers: mods,
      windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
    };
    const t0 = Date.now();
    let wedged = false;
    try {
      await conn.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...combo }, MODAL_PROBE_MS);
      await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...combo }, MODAL_PROBE_MS);
      // keyDown 常常在模态立起来**之前**就返回了（实测 3 ms 返回、keyUp 才挂住），
      // 所以「投完了」不等于「端点还活着」——必须再问一句最便宜的 evaluate。
      await conn.send("Runtime.evaluate", { expression: "0", returnByValue: true }, MODAL_PROBE_MS);
    } catch (e) {
      if (!/^cdp_timeout/.test(e.message)) throw e;
      wedged = true;
    }
    const wedgedMs = Date.now() - t0;
    if (!wedged) return { key: spec.key, code: spec.code, modifiers: mods, endpointAlive: true, ms: wedgedMs };

    const probe = await ctx.helperCall("cdp_modal", { pid: ctx.pid }).catch((e) => ({ probeError: e.message }));
    const w = probe?.window;
    const describe = w
      ? `${w.subrole || w.role}${w.title ? ` ${JSON.stringify(w.title)}` : ""}` +
        `${w.text?.length ? ` — ${JSON.stringify(w.text.join(" / ").slice(0, 300))}` : ""}` +
        `${w.buttons?.length ? ` — buttons: ${w.buttons.join(", ")}` : ""}`
      : null;
    if (!ctx.dismiss) {
      throw new Error(
        (w
          ? `modal_opened: ${[...modifiers, key].join("+")} went in and the app put up a modal panel: ` +
            `${describe}. (Two measured routes into this: the keystroke reaches AppKit's menu ` +
            `key-equivalent lookup and the item it hits opens an NSAlert — Obsidian 1.13.7 — or the ` +
            `app's own renderer code asks its main process for one. Same result either way.) `
          : `cdp_timeout: ${[...modifiers, key].join("+")} went in, but the DevTools endpoint stopped ` +
            `answering within ${MODAL_PROBE_MS}ms and AX sees no modal window on pid ${ctx.pid} ` +
            `(${probe?.windows ?? "?"} window(s)${probe?.probeError ? `; the AX probe itself failed: ${probe.probeError}` : ""}). `) +
          `The endpoint is WEDGED: it lives on the app's main thread, the modal run loop ` +
          `(-[NSApplication _doModalLoop:]) holds that thread, so every later desktop_web call on ` +
          `pid ${ctx.pid} — /json included — will time out until the panel goes away. Nothing else was ` +
          `sent. Three ways out, all outside CDP: (1) call this op again with dismiss:true and it posts ` +
          `one Escape to THIS pid (event-record path, never system-wide); (2) desktop_input ` +
          `keys:["escape"] with the same pid; (3) press a specific button with desktop_query + ` +
          `desktop_do${w?.buttons?.length ? ` (this panel offers: ${w.buttons.join(", ")})` : ""} — AX ` +
          `answers normally while the endpoint does not (measured 3–26ms).`
      );
    }
    // dismiss:true —— 按 pid 投一发 Escape，再核实端点真的回来了
    const tD = Date.now();
    let dismissErr = null;
    try {
      await ctx.helperCall("key", { pid: ctx.pid, key: "escape", menu: false });
    } catch (e) {
      dismissErr = e.message;
    }
    let recovered = false;
    let recoveredMs = null;
    for (let i = 0; i < 6 && !recovered; i++) {
      try {
        await conn.send("Runtime.evaluate", { expression: "0", returnByValue: true }, 1000);
        recovered = true;
        recoveredMs = Date.now() - tD;
      } catch { /* 还没回来，再等一拍 */ }
    }
    if (!recovered) {
      throw new Error(
        `modal_not_dismissed: ${[...modifiers, key].join("+")} opened ${describe || "a panel that AX could not see"} ` +
          `and the Escape posted to pid ${ctx.pid} did not bring the endpoint back within ` +
          `${Date.now() - tD}ms${dismissErr ? ` (the Escape itself was refused: ${dismissErr})` : ""}. ` +
          `This panel does not answer to Escape — press one of its buttons by name with desktop_query + ` +
          `desktop_do${w?.buttons?.length ? ` (${w.buttons.join(", ")})` : ""}.`
      );
    }
    return {
      key: spec.key, code: spec.code, modifiers: mods,
      modalOpened: w || { seen: false },
      dismissed: "escape", dismissRoute: "per-pid event record (helper `key`), never system-wide",
      wedgedMs, recoveredMs,
      note: "the keystroke DID go in — it opened a modal panel, which was then dismissed with one " +
        "Escape aimed at this pid (Escape picks the panel's cancel button). Whatever that panel was " +
        "going to confirm did NOT happen.",
    };
  }
  if (editCommand) {
    // `commands` 是 macOS 专有：Chromium 把它当作渲染进程里的编辑命令执行。
    const base = {
      key: spec.key, code: spec.code, modifiers: mods,
      windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
      text: spec.text, unmodifiedText: spec.text,
    };
    await conn.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, commands: [editCommand] });
    await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return { key: spec.key, code: spec.code, modifiers: mods, command: editCommand };
  }
  const base = {
    key: spec.key, code: spec.code, modifiers: mods,
    windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
  };
  // 可打印键 keyDown 带 text 才会有 keypress / input；功能键走 rawKeyDown
  const printable = !!spec.text;
  await conn.send("Input.dispatchKeyEvent", {
    type: printable ? "keyDown" : "rawKeyDown", ...base, ...(printable ? { text: spec.text, unmodifiedText: spec.text } : {}),
  });
  await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  return { key: spec.key, code: spec.code, modifiers: mods };
}

// --------------------------------------------------------------------- ops

async function clickAt(conn, x, y, { button = "left", clickCount = 1 } = {}) {
  await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
  await conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
}

/// 真的按下、移动、抬起，不是页面里 dispatch 一个 MouseEvent：走 Input.dispatchMouseEvent
/// 的事件是 isTrusted 的，而且中间的每一步都会走一遍页面的 mousemove/pointermove
/// 处理器——靠 rAF 跟手的拖拽（拖条、看板、画布）只认这个。
async function dragPath(conn, from, to, { button = "left", steps = 12, delayMs = 12 } = {}) {
  const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;
  const path = [];
  for (let i = 1; i <= steps; i++) {
    const k = i / steps;
    path.push([from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k]);
  }
  await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y, button: "none", buttons: 0 });
  await conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button, buttons, clickCount: 1 });
  for (const [x, y] of path) {
    await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button, buttons });
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }
  await conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button, buttons: 0, clickCount: 1 });
  return { steps: path.length };
}

/**
 * 通知驱动的等待。跨进程只有三次往返：装（Runtime.evaluate）、被叫醒
 * （Runtime.bindingCalled，页面主动推）、拆（Runtime.evaluate）。条件一开始就成立时
 * 只有一次。返回体里的 `evals` 就是这个次数，`wokeOn` 说是谁叫醒的。
 */
async function waitFor(conn, args) {
  const timeout = Math.min(Math.max(Number(args.timeout ?? 5000), 100), 120_000);
  const selector = args.selector ? String(args.selector) : null;
  const text = args.text != null ? String(args.text) : null;
  const state = args.state === "gone" ? "gone" : "present";
  if (!selector && !text) {
    throw new Error(
      'op wait needs `selector` (CSS, optionally narrowed by `text`), or `text` alone (matched against ' +
        'the page text). It waits for a NOTIFICATION, not by re-reading the page — there is deliberately ' +
        'no JavaScript predicate here: that would be op:"eval" wearing a different name, and eval is gated ' +
        "as a write while wait is a read."
    );
  }
  const binding = "__aomWake";
  await conn.send("Runtime.enable");
  await conn.send("Runtime.addBinding", { name: binding });
  const t0 = Date.now();
  let evals = 0;
  const woken = new Promise((resolve) => {
    const off = conn.on((m) => {
      if (m.method !== "Runtime.bindingCalled" || m.params?.name !== binding) return;
      off();
      let p = {};
      try { p = JSON.parse(m.params.payload || "{}"); } catch {}
      resolve(p);
    });
    // 超时也要把订阅摘掉，别让它挂在连接上
    setTimeout(() => { off(); resolve(null); }, timeout + 50);
  });
  evals++;
  const install = (await call(conn, WAIT_FN, { selector, text, state, binding, pollMs: 1000 })).value;
  // 回声字段叫 waitText 不叫 text：desktop_web 的 `text` 在别处是**页面的**文字
  // （_fromApp 标的就是它），而这里是调用方自己给的串，不该被标成应用在说话。
  const base = { selector, waitText: text, state, timeoutMs: timeout };
  if (install?.immediate) {
    return { ...base, matched: true, wokeOn: "immediate", ms: Date.now() - t0, evals, pageChecks: install.checks };
  }
  const hit = await Promise.race([
    woken,
    new Promise((r) => setTimeout(() => r(null), timeout)),
  ]);
  evals++;
  await call(conn, WAIT_STOP_FN, {}).catch(() => {});
  if (!hit) {
    return { ...base, matched: false, wokeOn: "timeout", ms: Date.now() - t0, evals };
  }
  return {
    ...base, matched: true, wokeOn: hit.via === "poll" ? "poll" : "notification",
    ms: Date.now() - t0, evals, pageChecks: hit.checks,
  };
}

/// 端点问不通时，按 pid 用 AX 看一眼是不是被一扇模态框占住了；是就投一发 Escape。
///
/// 只在 `dismiss:true` 时被调用。返回 null 表示「端点本来就通，什么都没做」——这条路
/// 不该在一次正常调用上多花钱，所以先用一个 1.5 s 的短探测判有没有必要。
async function unwedgeIfModal(port, pid, helperCall) {
  try {
    await listTargets(port, JSON_PROBE_MS);
    return null;  // 端点通着，没有要收的框
  } catch {}
  const probe = await helperCall("cdp_modal", { pid }).catch(() => null);
  if (!probe?.modal) {
    return { probed: true, modal: false, note: "the endpoint does not answer and AX sees no modal window on this pid" };
  }
  const t0 = Date.now();
  await helperCall("key", { pid, key: "escape", menu: false }).catch(() => {});
  let backMs = null;
  for (let i = 0; i < 6; i++) {
    try { await listTargets(port, 500); backMs = Date.now() - t0; break; } catch {}
  }
  return {
    probed: true, modal: true, window: probe.window,
    dismissed: "escape", dismissRoute: "per-pid event record (helper `key`), never system-wide",
    endpointBackMs: backMs,
  };
}

/// 点击的第二段过闸：读目标的可见文字，带着它再向 helper 要一次端口。
/// 抛出去的是 helper 的原话（destructive_declined / takeover_by_user / …），调用方看到
/// 的措辞与 AX 通道完全一致——这正是「同一道闸」要的效果。
async function gateWebClick(conn, getPort, args, where) {
  let labels = [];
  try {
    const r = (await call(conn, LABEL_FN, where)).value;
    labels = (r && r.labels) || [];
  } catch {}
  await getPort({ app: args.app, pid: args.pid, op: "click", web_label: labels.join("\n") });
}

async function resolveTarget(conn, args, ctx) {
  const r = (await call(conn, RESOLVE_FN, { ref: args.ref, selector: args.selector })).value;
  if (r.error) {
    // 「找不到」最常见的原因不是页面变了，是**换了一张页面**（缺陷 4）。把当前 target
    // 是谁、这个应用现在有几张，一起说出来，别让调用方对着另一张页面猜。
    const where = ctx
      ? ` [target ${ctx.target}${ctx.targetTitle ? ` — ${JSON.stringify(ctx.targetTitle)}` : ""}` +
        `${ctx.targets > 1 ? `, ${ctx.targets} page targets in this app — op:"targets" lists them` : ""}]`
      : "";
    throw new Error(r.error + where);
  }
  if (r.occludedBy && !args.force) {
    throw new Error(
      `occluded: ${r.tag} at (${Math.round(r.x)},${Math.round(r.y)}) is covered by ${r.occludedBy} — a modal, ` +
        `dropdown or overlay is probably open; deal with that first (read again), or pass force:true, ` +
        `or method:"dom" to call .click() on it regardless`
    );
  }
  return r;
}

/**
 * desktop_web 的入口。`getPort(args)` 由 server 提供：向 helper 查这个 pid 的调试端口，
 * 查不到就抛 cdp_unavailable——这一步同时让同意闸和接管边界生效，所以每个 op 都要过它。
 */
export async function webTool(args, getPort, helperCall = null) {
  if (typeof WebSocket === "undefined") {
    throw new Error(
      `desktop_web needs Node 22 or newer (built-in WebSocket); this server runs on ${process.version}. ` +
        "Every other desktop_* tool works on this Node; upgrade Node to use the app-object channel."
    );
  }
  const op = args.op || "read";
  // helper 按 op 归档闸门（cmdCdpPort）。它认识的档名是命令名，不是这里的 op 名，
  // 所以新动词在这边先翻译过去，别让一个没被认出来的名字静默落进「只读」那一档：
  //   drag  → click   （按下、移动、抬起，写操作，和 click 同一档）
  //   wait  → 只读    （页内 MutationObserver，调用方给不了 JS，拿不到 eval 的能力）
  // eval 归 set_value（最严的一档）是有意的：页面里一行 JS 就能做 click + type 能做的
  // 一切，还能读走登录态；按它「实际能干什么」定档，不按它「叫什么」。
  const GATE_OP = { drag: "click", wait: "read", targets: "read" };
  // click 走两段过闸（审计 A-7）。删除类确认判的是**控件的标签**，而标签在 DOM 里——
  // 不先连上页面就读不到它，可端口本身又要先过闸才拿得到。所以：
  //   第一段 op:"read"  —— 只读那一档，拿到端口（应用同意闸照旧生效）
  //   读标签
  //   第二段 op:"click" —— 带着标签过写操作那一档：接管、别家托管、删除类确认
  // 两段之间没有任何事件被投出去，闸仍然在动手之前。代价是一次多余的 helper 往返。
  const twoPhase = op === "click";
  const { pid, port, app, portSource } = await getPort({
    app: args.app, pid: args.pid, op: twoPhase ? "read" : GATE_OP[op] || op,
  });
  // `portSource` 说的是端口是怎么知道的：`launch` = 本 helper 拉起时记下的，
  // `argv` = 从进程自己的 argv 里恢复的（helper 重启过）。调用方看得见这一层，
  // 是因为「重启之后还通不通」正是这条通道最容易静默失效的地方。
  const base = { pid, port, ...(portSource ? { portSource } : {}) };
  if (op === "targets") {
    const all = await listTargets(port);
    const b = bound.get(pid);
    return {
      ...base, app: app?.name, bound: b?.id || null,
      targets: all.map((t) => ({ ...brief(t), bound: b ? t.id === b.id : undefined })),
    };
  }
  // `dismiss:true` 在**任何** op 上都先做一件事：如果端点此刻被一扇模态框占住，先把它
  // 收掉，再做调用方要的事。理由是这个洞是实际撞上的——一次组合键把应用弄出一扇框、
  // 报了 modal_opened 之后，**下一次** desktop_web 调用连 /json 都问不到，于是「再调一次
  // 带 dismiss:true」这条救法自己也走不通。收框走的是按 pid 的事件记录路径，不经 CDP，
  // 所以它恰恰是端点挂住时唯一还能用的那条。
  let unwedged = null;
  if (args.dismiss === true && helperCall) {
    unwedged = await unwedgeIfModal(port, pid, helperCall);
    if (unwedged) base.unwedged = unwedged;
  }
  const picked = await pickTarget(port, pid, args.target);
  const t = picked.t;
  const conn = await connect(t.webSocketDebuggerUrl);
  base.target = t.id;
  base.targetTitle = t.title;
  // 这个应用现在有几张页面、我们是不是刚跟回了被新窗口挤下去的那张——每次都说。
  // 缺陷 4 的复现里，read 返回 0 元素时最需要的就是这两个字段。
  if (picked.pages.length > 1) base.targets = picked.pages.length;
  if (picked.followed) {
    base.followedTarget = true;
    base.note = `the app opened another window since this pid was first driven (${picked.pages.length} page targets ` +
      `now); stayed on the bound target ${t.id}. Pass \`target\` to switch, or op:"targets" to see them all`;
  }
  if (picked.rebound) base.reboundTo = t.id;

  switch (op) {
    case "eval": {
      if (!args.expression) throw new Error("op eval needs `expression`");
      const r = await evaluate(conn, String(args.expression), args.awaitPromise !== false);
      const out = { ...base, type: r.type };
      if ("value" in r) out.value = r.value;
      else if (r.description) out.description = r.description;
      return out;
    }
    case "read": {
      const r = (
        await call(conn, READ_FN, {
          container: args.container || null,
          max: Number(args.maxElements ?? DEFAULT_MAX_ELEMENTS),
          maxText: Number(args.maxText ?? DEFAULT_MAX_TEXT),
        })
      ).value;
      if (r.error) throw new Error(r.error);
      return { ...base, ...r };
    }
    case "click": {
      let x = args.x, y = args.y, tag;
      if (args.ref || args.selector) {
        if (args.method === "dom") {
          // method:"dom" 也是一次点击，同样要过第二段闸——它绕过的是鼠标事件，不是闸门。
          await gateWebClick(conn, getPort, args, { ref: args.ref, selector: args.selector });
          const ok = (await call(conn, DOM_CLICK_FN, { ref: args.ref, selector: args.selector })).value;
          if (!ok) throw new Error(args.ref ? `stale_ref: ${args.ref}; call op:"read" again` : `no_match: ${args.selector}`);
          return { ...base, clicked: args.ref || args.selector, method: "dom" };
        }
        const r = await resolveTarget(conn, args, base);
        x = r.x; y = r.y; tag = r.tag;
        if (r.matchCount > 1) base.matchCount = r.matchCount;
        if (r.disabled) base.note = "the element is disabled; the click was delivered anyway";
      } else if (x == null || y == null) {
        throw new Error("op click needs `ref`, `selector`, or `x`+`y` (viewport pixels)");
      }
      // 第二段过闸：读标签，带着它再问一次 helper。helper 那边 currentCommand 是
      // "click"、element 为 nil，于是走 destructiveIntent 的 web_label 分支——和 AX 通道
      // 点同一个按钮撞的是同一份词表、同一块面板。读不到标签就送空串：闸照走（接管 /
      // 托管 / 终端档），只是删除那一条没有证据可判，与 AX 侧读不到标签时同解。
      await gateWebClick(conn, getPort, args, {
        ref: args.ref || null, selector: args.selector || null,
        x: args.ref || args.selector ? null : x, y: args.ref || args.selector ? null : y,
      });
      await clickAt(conn, x, y, { button: args.button, clickCount: args.clickCount });
      return { ...base, clicked: args.ref || args.selector || "point", at: [Math.round(x), Math.round(y)], tag, method: "mouse" };
    }
    case "type": {
      if (args.text == null) throw new Error("op type needs `text`");
      const out = { ...base };
      if (args.ref || args.selector) {
        const r = await resolveTarget(conn, args, base);
        await clickAt(conn, r.x, r.y);
        out.focused = args.ref || args.selector;
      }
      if (args.clear) await evaluate(conn, `document.execCommand("selectAll")`);
      const text = String(args.text);
      if (args.perKey) {
        // 每个字符一对 keyDown/keyUp：靠 keydown 驱动的界面（联想、命令面板的过滤）要这个
        for (const ch of text) {
          const spec = keySpec(ch) || { key: ch, code: "", keyCode: 0, text: ch };
          const base2 = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: spec.shift ? 8 : 0 };
          await conn.send("Input.dispatchKeyEvent", { type: "keyDown", ...base2, text: ch, unmodifiedText: ch });
          await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...base2 });
        }
        out.method = "perKey";
      } else {
        await conn.send("Input.insertText", { text });
        out.method = "insertText";
      }
      out.typed = text.length;
      if (args.pressEnter) await pressKey(conn, "Enter");
      return out;
    }
    case "key": {
      if (!args.key) throw new Error("op key needs `key`");
      return {
        ...base,
        pressed: await pressKey(conn, args.key, args.modifiers, {
          helperCall, pid, dismiss: args.dismiss === true,
        }),
      };
    }
    case "drag": {
      const from = args.ref || args.selector
        ? await resolveTarget(conn, args, base)
        : (args.x == null || args.y == null ? null : { x: args.x, y: args.y });
      if (!from) throw new Error('op drag needs a start: `ref`, `selector`, or `x`+`y` (viewport pixels)');
      const to = args.toRef || args.toSelector
        ? await resolveTarget(conn, { ref: args.toRef, selector: args.toSelector, force: args.force }, base)
        : (args.toX == null || args.toY == null ? null : { x: args.toX, y: args.toY });
      if (!to) throw new Error('op drag needs an end: `toRef`, `toSelector`, or `toX`+`toY` (viewport pixels)');
      const r = await dragPath(conn, from, to, {
        button: args.button, steps: Number(args.steps ?? 12), delayMs: Number(args.stepDelay ?? 12),
      });
      return {
        ...base,
        dragged: args.ref || args.selector || "point",
        to: args.toRef || args.toSelector || "point",
        from: [Math.round(from.x), Math.round(from.y)],
        at: [Math.round(to.x), Math.round(to.y)],
        steps: r.steps, method: "mouse",
      };
    }
    case "wait": {
      return { ...base, ...(await waitFor(conn, args)) };
    }
    case "screenshot": {
      const t0 = Date.now();
      const shot = await conn.send("Page.captureScreenshot", { format: "png" });
      const png = Buffer.from(shot.data, "base64");
      const path = args.path || join(tmpdir(), `agent-on-mac-web-${Date.now()}.png`);
      writeFileSync(path, png);
      const out = { ...base, path, bytes: png.length, ms: Date.now() - t0 };
      if (png.length > 24 && png.toString("ascii", 1, 4) === "PNG") {
        out.width = png.readUInt32BE(16);
        out.height = png.readUInt32BE(20);
      }
      if (args.inline) out._image = { data: shot.data, mimeType: "image/png" };
      return out;
    }
    default:
      throw new Error(
        `unknown op "${op}" for desktop_web; use targets | eval | read | click | drag | type | key | wait | screenshot`
      );
  }
}

/** 进程退出前把连接收掉，别让 Electron 那头留着半开的 socket。 */
export function closeAll() {
  for (const [, c] of conns) {
    try { c.ws.close(); } catch {}
  }
  conns.clear();
}
