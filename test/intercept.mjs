// 挡住之后要说话。
//
// 托管期间用户的点击和按键会被挡下——这本身早就有了。缺的是**告诉他**：
// 点一下没反应、再点还是没反应，屏幕上那圈走马灯并不会说"你可以拿回去"，
// 于是"被托管"看起来就像"这台机器坏了"。agent-in-chrome 在页面里踩过同一条，
// 它的屏蔽器拦下真人事件会当场浮出一句话并指向接管入口，两秒内只说一次。
//
// 这套断言要求两个受众都被照顾到：
//   给人：屏幕上真的浮出一句话，指向那颗「接管」按钮，而且不会把按钮盖住
//   给 agent：session status 里看得见"有人在敲你正开着的这个窗口"，并被告知该问一句
import { spawn, execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  startClient, sleep, check, skipHid, failures, skips, ROOT, postUserEvent, machineIdle,
  frontmostName,
} from "./lib/client.mjs";
import { reapOrphans } from "./lib/procs.mjs";

const FIXTURE = join(ROOT, "bin", "aom-fixture");
const FIXTURE_SRC = join(ROOT, "test/fixture/FixtureApp.swift");
if (!existsSync(FIXTURE) || statSync(FIXTURE).mtimeMs < statSync(FIXTURE_SRC).mtimeMs) {
  execSync(`swiftc -O -swift-version 5 -framework AppKit -o "${FIXTURE}" "${FIXTURE_SRC}"`, {
    stdio: "inherit",
  });
}
// 同 focus：起 fixture 之前记，之后就被它自己抢走了
const userApp = (() => {
  try {
    return frontmostName();
  } catch {
    return null;  // 问不出来就不还，别把人塞进一个他没在用的应用
  }
})();

reapOrphans(["aom-fixture"]);
// 前台相关的断言必须让 fixture 真的能上前台：accessory 策略下它永远拿不到前台，
// 于是"点击落到遮罩上""按键被吞"这些全都测不到（takeover 用的是同一个开关）。
const fixture = spawn(FIXTURE, [], {
  stdio: "ignore",
  env: { ...process.env, AOM_FIXTURE_REGULAR: "1" },
});
await sleep(1500);

const c = startClient();
await c.rpc("initialize", { protocolVersion: "2024-11-05" });
// **按自己 spawn 的 pid 寻址，不按名字。** `aom-fixture` 这个名字在这台机器上有歧义：
// 可以同时跑好几个 agent 会话、好几份检出，还有实验脚本会拉起自己的 fixture 实例。
// 名字解析拿到的是进程表先给出来的那一个——读到别人的实例，断言读回的就是别人的状态
// （2026-09-06 实测：一个并行会话的复现脚本拉起了第二个同名 fixture，reach 因此红了两次）。
// 这和「按名字 pkill」是同一类错：按名字寻址别人的进程。
const APP = { pid: fixture.pid };
const health = await c.tool("desktop_app", { op: "status" });
const HELPER_PID = health.pid;
if (!health.axTrusted) {
  console.log("SKIP: Accessibility not granted");
  fixture.kill();
  c.kill();
  process.exit(0);
}
const held = async () =>
  (await c.tool("desktop_session", { op: "status" })).locks?.find((l) => /fixture/i.test(l.name));
/// 提示画在 helper 自己的窗口上，所以就用我们自己的工具去看它——
/// 用户看得见的东西，测试也应该从同一个地方看见。
/// **按 pid 找我们自己那个 helper，不要按名字。** `app:"axd"` 是有歧义的：这台机器上
/// 可以同时跑好几个 helper（别的 agent 会话一个、runtime 一个），名字解析会拿到进程表
/// 先给出来的那一个。实测（2026-09-05，机器上另有一个别的会话的
/// `~/.agent-on-mac/runtime/bin/axd`）：这条查询连着两次读回 `[]`——连一直在的那颗
/// 「接管」按钮都没有，因为读的是**别人的** helper，它身上本来就没有覆盖层。
/// 这和今天那条「按名字 pkill 会打死别的会话」是同一类错：按名字寻址别人的进程。
const hintNodes = async () =>
  (await c.tool("desktop_query", {
    pid: HELPER_PID,
    scope: "app",
    filter: { text: "接管", actionable: false },
    fields: "frames",
  })).nodes || [];

await c.tool("desktop_session", { op: "hold", ...APP, keyboard: true });
// 激活是异步的，而被托管的应用**不会自己留在前台**：闸门挡住它自抢，毫秒级守卫在
// 「agent 要的前台」那个标记过期之后把前台还给用户的应用。所以要的是「反复要，直到
// 拿到」，不是「要一次然后睡 1.2 秒」——实测（2026-09-05 全量第一遍）一次 activate
// 之后读回来是 Finder，整段用例静默跳过。写法照 test/tapstall.mjs 的那个循环。
let front = "";
for (let i = 0; i < 16; i++) {
  await c.tool("desktop_app", { op: "activate", ...APP });
  await sleep(400);
  front = frontmostName();
  if (/fixture/i.test(front || "")) break;
}
// 拿到前台之后还要让遮罩落到位再点。原来这里是「一次 activate + 睡 1.2 秒」，
// 改成重试循环之后最快 400ms 就跳出，于是合成的点击赶在遮罩之前落到 fixture 自己身上
// ——实测（2026-09-05 全量第六遍）`userBlocked` 与 `hintsShown` 全是 undefined，
// 四条断言一起红，而 `frontmost` 明明是 true。补回那段落位时间。
if (/fixture/i.test(front || "")) await sleep(900);
if (!/fixture/i.test(front || "")) {
  skipHid(`拦截提示用例 — fixture 没能拿到前台（现在是 ${front}），点击落不到遮罩上`);
} else if (!machineIdle()) {
  skipHid("拦截提示用例 — 机器上有人在动，合成的点击会和真人撞车");
} else {
  // 找遮罩中心：托管状态里就带着它的位置，不用猜
  const lock = await held();
  const scrim = lock?.scrim;
  check("前提：托管状态里能拿到遮罩的位置", Array.isArray(scrim), JSON.stringify(lock));
  if (Array.isArray(scrim)) {
    const [sx, sy, sw, sh] = scrim;
    const px = sx + Math.floor(sw / 2);
    const py = sy + Math.floor(sh / 2);

    // 护栏要的是「投递那一刻 fixture 就在前台」。而被托管的应用**不会自己留在前台**：
    // 闸门挡住它自抢，毫秒级守卫在「agent 要的前台」那个标记过期之后就把前台还给用户
    // 那个应用。上面那个循环拿到的前台，到这里往往已经不在了——`postUserEvent` 自己的
    // 四次重试之间不重新 activate，于是四次全被护栏拒，整段静默跳过（实测：全量第一遍
    // 就跳了这一条，而它验的正是「拦下来之后要说话」）。
    // 所以每投一次之前重新 activate 一次；八轮还拿不到就**红**，并说出每一轮前台是谁——
    // 机器此刻是空闲的（上面已经判过），拿不到前台就是一件该查的事，不是一次跳过。
    let posted = false;
    const seen = [];
    for (let i = 0; i < 8 && !posted; i++) {
      await c.tool("desktop_app", { op: "activate", ...APP });
      await sleep(350);
      const f = frontmostName();
      seen.push(f);
      if (!/fixture/i.test(f || "")) continue;
      posted = postUserEvent(`click ${px} ${py}`, "aom-fixture");
    }
    check(
      "前提：合成的那一下用户点击真的投出去了（每投一次前先把 fixture 重新激活一次）",
      posted, `八轮里前台依次是 ${JSON.stringify(seen)}`
    );
    if (!posted) {
      // 上面那条已经红了；下面几条依赖它，没有可断言的现场
    } else {
      await sleep(700);
      const after = await held();
      check(
        "用户的点击被记到账上（agent 因此知道有人在敲这个窗口）",
        (after?.userBlocked ?? 0) >= 1,
        JSON.stringify(after)
      );
      check(
        "而且明确告诉 agent 该做什么，而不是只给个数字",
        /交还|接管/.test(after?.userBlockedNote || ""),
        after?.userBlockedNote
      );

      // 提示是**异步**画上去的（点击被挡下 → helper 主线程重排覆盖层 → 窗口发布）。
      // 只读一次会读到还没画完的那一拍——实测（2026-09-05 全量第九遍）读回空数组 `[]`，
      // 连一直在的那颗「接管」按钮都没有，也就是那一刻 axd 的窗口整个读不到。
      // 等它出现，上限 4 秒；真没出来照样红。
      let nodes = [];
      for (let i = 0; i < 16; i++) {
        nodes = await hintNodes();
        if (nodes.some((n) => /正在操作/.test(n.value || n.name || n.text || ""))) break;
        await sleep(250);
      }
      check(
        "屏幕上真的浮出了一句话，指向「接管」",
        nodes.some((n) => /正在操作/.test(n.value || n.name || n.text || "")),
        JSON.stringify(nodes.map((n) => n.value || n.name || n.text)).slice(0, 200)
      );

      // 提示不能挡住那颗按钮 —— 指路的东西把路堵了是最糟的一种好意
      const chip = lock?.chip;
      const hint = nodes.find((n) => /正在操作/.test(n.value || n.name || n.text || ""));
      if (Array.isArray(chip) && hint?.frame) {
        const [cx, cy, cw, ch] = chip;
        const [hx, hy, hw, hh] = hint.frame;
        const overlaps = hx < cx + cw && hx + hw > cx && hy < cy + ch && hy + hh > cy;
        check("提示不与「接管」按钮重叠", !overlaps, JSON.stringify({ chip, hint: hint.frame }));
      }

      // 连点不会被喊五遍。
      // 守卫拒绝注入（前台在那一刻变了）是产品的正确行为，可它和"产品没记账"在结果
      // 里长得一模一样 —— 原来这里丢掉了返回值，于是一次拒绝就变成一条产品红。按
      // **真的发出去几下**来算账。
      let posted = 1; // 上面那一下
      for (let i = 0; i < 3; i++) {
        if (postUserEvent(`click ${px} ${py}`, "aom-fixture")) posted++;
        await sleep(120);
      }
      await sleep(500);
      const spammed = await held();
      check(
        "连点：次数照记，但两秒内只喊一遍",
        (spammed?.userBlocked ?? 0) >= posted && (spammed?.hintsShown ?? 99) <= 2,
        JSON.stringify({ blocked: spammed?.userBlocked, hints: spammed?.hintsShown, posted })
      );

      // 被吞掉的按键是同一件事的另一半
      const beforeKeys = (await held())?.userBlocked ?? 0;
      await sleep(2200); // 越过节流窗，让这次按键有机会自己喊一声
      // 这 2.2 秒里前台多半已经不是 fixture 了：「agent 要的前台」那个标记只有 2 秒，
      // 过期之后毫秒级守卫就把前台还给用户的应用（那正是它该做的）。不重新要一次，
      // `--expect-front` 会拒掉这一发，整条用例静默跳过——实测（2026-09-05）单跑
      // 与全量各撞到一次 `按键记账用例 — 守卫拒绝了合成按键`。
      // 和上面那条一样：拿到前台和投出去之间还有一段，守卫会在那一段里把前台还回去。
      // 所以**每投一次之前**都重新 activate 一次，而不是先循环拿到前台再投一次。
      let keyPosted = false;
      const seenK = [];
      for (let i = 0; i < 8 && !keyPosted; i++) {
        await c.tool("desktop_app", { op: "activate", ...APP });
        await sleep(300);
        const f = frontmostName();
        seenK.push(f);
        if (!/fixture/i.test(f || "")) continue;
        keyPosted = postUserEvent("key A", "aom-fixture");
      }
      check(
        "前提：合成的那一下用户按键真的投出去了（每投一次前先把 fixture 重新激活一次）",
        keyPosted, `八轮里前台依次是 ${JSON.stringify(seenK)}`
      );
      if (keyPosted) {
        await sleep(600);
        const afterKey = await held();
        check(
          "被吞掉的按键也记账（只提示鼠标那一半，用户照样莫名其妙）",
          (afterKey?.userBlocked ?? 0) > beforeKeys,
          JSON.stringify({ before: beforeKeys, after: afterKey?.userBlocked })
        );
      }
    }
  }
}

// 解除托管之后，提示不该还留在屏幕上
await c.tool("desktop_session", { op: "release", ...APP });
await sleep(800);
const leftover = await hintNodes();
check(
  "解除托管后提示不再留在屏幕上",
  !leftover.some((n) => /正在操作/.test(n.value || n.name || n.text || "")),
  JSON.stringify(leftover.map((n) => n.value || n.name || n.text)).slice(0, 160)
);

// 收工把前台还给用户。这套必须占前台才测得成，但"必须占"不等于"占完就扔在那儿"——
// 让人跑完测试之后还得自己切回去，是最容易积累的那种烦躁。
try {
  if (userApp) {
    execSync(`osascript -e 'tell application "${userApp}" to activate' 2>/dev/null || true`);
  }
} catch {}

fixture.kill();
c.kill();
console.log(failures() ? `\n${failures()} failed` : `\nall passed${skips() ? `, ${skips()} skipped` : ""}`);
process.exit(failures() ? 1 : 0);
