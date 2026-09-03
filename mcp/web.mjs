// 应用对象通道：Electron 应用的渲染进程，走 Chrome DevTools Protocol。
//
// 和 agent-in-chrome 是同一条路（那边经扩展、这边直连 WebSocket），所以工具面也照它的
// 样子：targets / eval / read（带 ref 的可交互元素表）/ click / type / key / screenshot。
// 与桌面那几档的差别只有一件事：它**完全不经过界面**——不读 AX 树、不投事件到窗口、
// 截图不走屏幕录制，也就没有前台可抢（docs/NO-FOREGROUND-ROUTES.md 实验二与「已实现」）。
//
// 端口只在启动时能给，所以这条通道只对 agent 自己用 desktop_app{open} 拉起的进程存在。
// 每一步动手前都先向 helper 查 `cdp_port`：查得到才连，查不到就是 cdp_unavailable；
// 那次查询走 helper 的 resolveApp，应用同意闸和用户接管对这条通道因此同样生效。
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
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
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
  fail(msg) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(msg));
    }
    this.pending.clear();
    for (const [k, c] of conns) if (c === this) conns.delete(k);
  }
  send(method, params = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp_timeout: ${method} did not answer within ${CDP_CALL_MS}ms`));
      }, CDP_CALL_MS);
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

/** /json 列表，等到端点就绪为止（进程刚起来时会连接被拒几百毫秒到几秒）。 */
async function listTargets(port) {
  const deadline = Date.now() + DEVTOOLS_READY_MS;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json`);
      if (r.ok) return await r.json();
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `cdp_connect_failed: no DevTools endpoint on 127.0.0.1:${port} after ${DEVTOOLS_READY_MS}ms ` +
      `(${lastErr?.message || "?"}) — the app may still be starting, or it exited. If it was quit and ` +
      "reopened by the user, that instance has no port: CDP only reaches processes this agent launched"
  );
}

async function pickTarget(port, want) {
  const all = await listTargets(port);
  let t;
  if (want) {
    const w = String(want);
    t =
      all.find((x) => x.id === w) ||
      all.find((x) => (x.title || "").includes(w) || (x.url || "").includes(w));
    if (!t) {
      throw new Error(
        `no_match: no target with id/title/url matching "${w}"; use op:"targets" to list them`
      );
    }
  } else {
    t = all.find((x) => x.type === "page") || all[0];
    if (!t) throw new Error("cdp_connect_failed: the app exposes no targets yet");
  }
  if (!t.webSocketDebuggerUrl) {
    throw new Error(`cdp_connect_failed: target ${t.id} has no webSocketDebuggerUrl (already attached by DevTools?)`);
  }
  return t;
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

async function pressKey(conn, key, modifiers = []) {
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
  // Cmd / Ctrl 组合不发：实测（Obsidian 1.13.7，窗口不在前台）ctrl+a 或 meta+a 的一个
  // keyDown 就让整个 DevTools 端点挂死——同一连接、新开连接的 Runtime.evaluate 全部不再
  // 应答，进程只能 kill；shift+a、alt+a 正常。原因没查清（多半是主进程的菜单加速器在
  // 等一个不会来的回应），所以这里不赌：明说，并指回两条走得通的路。
  if (mods & 6) {
    throw new Error(
      `key_refused: ${key} with ${modifiers.join("+")} is not sent over the app-object channel — a ` +
        "Cmd/Ctrl combo through Input.dispatchKeyEvent wedged an Electron app's whole DevTools endpoint " +
        "in testing (every later command hung, even on a fresh connection). For the app's own " +
        "command, use op:\"eval\" (its API, or document.execCommand); for the real shortcut, use " +
        "desktop_input keys:[\"cmd+…\"] — the per-app event path, which does not go through CDP."
    );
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

async function resolveTarget(conn, args) {
  const r = (await call(conn, RESOLVE_FN, { ref: args.ref, selector: args.selector })).value;
  if (r.error) throw new Error(r.error);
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
export async function webTool(args, getPort) {
  if (typeof WebSocket === "undefined") {
    throw new Error(
      `desktop_web needs Node 22 or newer (built-in WebSocket); this server runs on ${process.version}. ` +
        "Every other desktop_* tool works on this Node; upgrade Node to use the app-object channel."
    );
  }
  const op = args.op || "read";
  const { pid, port, app } = await getPort({ app: args.app, pid: args.pid, op });
  const base = { pid, port };
  if (op === "targets") {
    const all = await listTargets(port);
    return {
      ...base, app: app?.name,
      targets: all.map((t) => ({ id: t.id, type: t.type, title: t.title, url: t.url })),
    };
  }
  const t = await pickTarget(port, args.target);
  const conn = await connect(t.webSocketDebuggerUrl);
  base.target = t.id;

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
          const ok = (await call(conn, DOM_CLICK_FN, { ref: args.ref, selector: args.selector })).value;
          if (!ok) throw new Error(args.ref ? `stale_ref: ${args.ref}; call op:"read" again` : `no_match: ${args.selector}`);
          return { ...base, clicked: args.ref || args.selector, method: "dom" };
        }
        const r = await resolveTarget(conn, args);
        x = r.x; y = r.y; tag = r.tag;
        if (r.matchCount > 1) base.matchCount = r.matchCount;
        if (r.disabled) base.note = "the element is disabled; the click was delivered anyway";
      } else if (x == null || y == null) {
        throw new Error("op click needs `ref`, `selector`, or `x`+`y` (viewport pixels)");
      }
      await clickAt(conn, x, y, { button: args.button, clickCount: args.clickCount });
      return { ...base, clicked: args.ref || args.selector || "point", at: [Math.round(x), Math.round(y)], tag, method: "mouse" };
    }
    case "type": {
      if (args.text == null) throw new Error("op type needs `text`");
      const out = { ...base };
      if (args.ref || args.selector) {
        const r = await resolveTarget(conn, args);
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
      return { ...base, pressed: await pressKey(conn, args.key, args.modifiers) };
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
      throw new Error(`unknown op "${op}" for desktop_web; use targets | eval | read | click | type | key | screenshot`);
  }
}

/** 进程退出前把连接收掉，别让 Electron 那头留着半开的 socket。 */
export function closeAll() {
  for (const [, c] of conns) {
    try { c.ws.close(); } catch {}
  }
  conns.clear();
}
