// Installer suite — runs entirely inside a throwaway HOME so it can never touch
// the user's real agent configs. Asserts the promises the installer makes:
// only our key is written, everything else in the file is untouched, uninstall
// removes exactly what install added, and backups do not pile up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildAgents, runAgents } from "../scripts/agents.mjs";
import { FLAGS_USAGE, winLauncherBody, removeData, classifyData } from "../scripts/install.mjs";
import { check, failures } from "./lib/client.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aom-home-"));

// SAFETY NET. The first run of this suite wrote into the developer's REAL
// ~/.claude.json: the Claude Code path registers through the `claude` binary,
// which follows its own $HOME and ignored the sandbox we passed in. Fingerprint
// every real config we could plausibly touch, and fail loudly if any of them
// changes — a test that can corrupt the machine it runs on is worse than no test.
const REAL_HOME = os.homedir();
const GUARDED = [
  path.join(REAL_HOME, ".claude.json"),
  path.join(REAL_HOME, ".codex", "config.toml"),
  path.join(REAL_HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
  path.join(REAL_HOME, ".kimi", "config.json"),
  path.join(REAL_HOME, ".config", "opencode", "opencode.json"),
  path.join(REAL_HOME, ".gemini", "config", "mcp_config.json"),
];
// Content, not mtime: ~/.claude.json is rewritten constantly by whatever Claude
// Code session is running right now, so an mtime guard cries wolf. What must
// hold is narrower and exact: whatever agent-on-mac state a real config had
// BEFORE the run — absent, or exactly the entry the user installed — is what it
// has after. "Our key must be absent" was the pre-install-era invariant; on a
// machine that genuinely runs agent-on-mac a mere presence check can no longer
// tell a leak from a real registration (2026-09-01: it cried wolf right after
// the first real install). ~/.claude.json additionally tolerates unrelated
// churn from live sessions but must not grow our sandbox paths.
const readOr = (f) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};
const entrySnapshot = (text) => {
  if (text == null) return null;
  try {
    const e = JSON.parse(text)?.mcpServers?.["agent-on-mac"];
    return e === undefined ? null : JSON.stringify(e);
  } catch {
    return text.includes("[mcp_servers.agent-on-mac]") ? "toml" : null;
  }
};
const LIVE_WRITTEN = path.join(REAL_HOME, ".claude.json");
const REAL_SNAPSHOT = Object.fromEntries(GUARDED.map((f) => [f, readOr(f)]));
const REAL_ENTRY_BEFORE = Object.fromEntries(GUARDED.map((f) => [f, entrySnapshot(readOr(f))]));
const SERVER = path.join(HOME, "runtime", "mcp", "server.mjs");
const LAUNCHER = path.join(HOME, "mcp-launcher.sh");
const opts = { home: HOME, platform: "darwin", serverPath: SERVER, mcpLauncher: LAUNCHER, yes: true };

const j = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const write = (p, o) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof o === "string" ? o : JSON.stringify(o, null, 2));
};

// ---- seed a fake machine: three clients with pre-existing content we must not disturb
const claudeJson = path.join(HOME, ".claude.json");
write(claudeJson, {
  numStartups: 42,
  mcpServers: { "some-other-tool": { command: "node", args: ["/x/y.mjs"] } },
});
const desktopCfg = path.join(
  HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"
);
write(desktopCfg, { mcpServers: { "unrelated": { command: "/bin/true", args: [] } } });
const codexToml = path.join(HOME, ".codex", "config.toml");
write(
  codexToml,
  `model = "o3"\n\n[mcp_servers.other]\ncommand = "node"\nargs = ["/tmp/other.mjs"]\n\n[tui]\ntheme = "dark"\n`
);
// WorkBuddy 种子按真机形状：自定义 server 住在**非隐藏**的 mcp.json；隐藏的 .mcp.json
// 是 WorkBuddy 自己的输出文件（connector-proxy 每次启动由它重写），那里还躺着一条
// 旧版安装器写错地方的我们的注册——install 必须把它摘掉，而不是留着误导人。
const workbuddyLive = path.join(HOME, ".workbuddy", "mcp.json");
write(workbuddyLive, {
  mcpServers: { "someone-else": { type: "stdio", command: "/bin/true", args: [], disabled: false } },
});
const workbuddyOut = path.join(HOME, ".workbuddy", ".mcp.json");
write(workbuddyOut, {
  mcpServers: {
    "connector-proxy": { type: "http", url: "http://127.0.0.1:49297/mcp" },
    "agent-on-mac": { command: "/stale/wrong-place.mjs", args: [] },
  },
});

// Antigravity 首启就在 ~/.gemini/config/ 建一个**空的** mcp_config.json（真机实测：
// 0 字节 + 一个 .migrated 标记）。种子按那个形状：JSON.parse 对它抛，而空文件不承载
// 任何客户端的配置——一个全新装的 Antigravity 不能被「不是合法 JSON」挡在注册之外。
const antigravityCfg = path.join(HOME, ".gemini", "config", "mcp_config.json");
write(antigravityCfg, "");
// 同一个 ~/.gemini 根下的 Gemini CLI 配置：两家共用这个根，各写各的文件
const geminiCfg = path.join(HOME, ".gemini", "settings.json");
write(geminiCfg, { theme: "dark", mcpServers: { "someone-else": { command: "node", args: ["/x/g.mjs"] } } });

const detected = buildAgents(opts).filter((a) => a.detected).map((a) => a.id);
check("detects the seeded clients", detected.includes("codex") && detected.includes("claude-code"), detected.join(","));
check("antigravity is detected by its own config dir", detected.includes("antigravity"), detected.join(","));
// 判据不能是 ~/.gemini 本身：那是和 Gemini CLI 共用的根。只装了 Gemini CLI 的机器
// （有 settings.json、没有 config/ 子目录）不许被认成装了 Antigravity。
const geminiOnly = path.join(HOME, "gemini-only-home");
write(path.join(geminiOnly, ".gemini", "settings.json"), { theme: "dark" });
check(
  "a Gemini-CLI-only machine is NOT taken for Antigravity",
  !buildAgents({ ...opts, home: geminiOnly }).find((a) => a.id === "antigravity").detected
);

// ---- runtime sync promise: mcp/ is synced as a DIRECTORY, so it only holds if
// no module in mcp/ imports relatively OUT of that directory. The first version
// of the installer synced a file list instead and shipped a runtime missing
// agent-identity/session-id/trace/secret-shape — every registered client then
// launched a server that died on ERR_MODULE_NOT_FOUND. A `../` import would
// reintroduce the same failure mode invisibly, so it is barred here.
const importEscapes = fs
  .readdirSync(path.join(ROOT, "mcp"))
  .filter((f) => f.endsWith(".mjs"))
  .flatMap((f) => {
    const src = fs.readFileSync(path.join(ROOT, "mcp", f), "utf8");
    const hits = [...src.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)].map((m) => m[1]);
    return hits.filter((spec) => spec.startsWith("../")).map((spec) => `${f}: ${spec}`);
  });
check(
  "mcp/ modules import nothing outside mcp/ (runtime dir-sync stays complete)",
  importEscapes.length === 0,
  importEscapes.join(", ") || "self-contained"
);
// Detection is "config dir exists OR binary on PATH" — a client really installed
// on this machine is legitimately detected even under a sandbox HOME. What must
// never happen is detecting one with no evidence at all, which would mean the
// installer creating config directories for software the user does not have.
const empty = path.join(HOME, "definitely-empty");
const inEmpty = buildAgents({ ...opts, home: empty }).filter((a) => a.detected);
const noEvidence = inEmpty.filter((a) => !a.binOnPath);
check(
  "no client is detected without evidence on disk or PATH",
  noEvidence.length === 0,
  noEvidence.map((a) => a.id).join(",") || "none"
);
check(
  "detection creates no directories for absent clients",
  !fs.existsSync(empty),
  fs.existsSync(empty) ? fs.readdirSync(empty).join(",") : "nothing created"
);

// ---- install
await runAgents("install", opts);

const afterClaude = j(claudeJson);
check("claude.json: our key written", !!afterClaude.mcpServers["agent-on-mac"]);
check(
  "claude.json: other keys untouched",
  afterClaude.mcpServers["some-other-tool"]?.args?.[0] === "/x/y.mjs" &&
    afterClaude.numStartups === 42
);
/// 这条目指没指到我们装的东西——**按路径比，不按 JSON 文本里的子串比**。
///
/// 原来是 `JSON.stringify(entry).includes(HOME)`：路径一进 JSON，Windows 的反斜杠
/// 就被转义成 `\\`，跟 HOME 里的单反斜杠永远对不上，于是这条断言在 Windows 上恒假
/// ——而注册项其实完全正确。路径要当路径比：先归一化，按**分隔符**切边界
/// （免得 `aom-home-x` 把 `aom-home-xy` 也算进来），win32 上再折一次大小写。
const underHome = (s) => {
  if (typeof s !== "string" || !s) return false;
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  return fold(path.resolve(s)).startsWith(fold(path.resolve(HOME)) + path.sep);
};
const claudeEntry = afterClaude.mcpServers["agent-on-mac"];
check(
  "claude.json: entry points at our launcher/server",
  [claudeEntry.command, ...(claudeEntry.args || [])].some(underHome),
  JSON.stringify(claudeEntry)
);

const toml = fs.readFileSync(codexToml, "utf8");
check("codex toml: our table added", toml.includes("[mcp_servers.agent-on-mac]"));
check(
  "codex toml: other tables and scalars preserved",
  toml.includes('[mcp_servers.other]') && toml.includes('model = "o3"') && toml.includes('[tui]')
);

// ---- WorkBuddy: registered in the file the app READS, cleaned out of the one it WRITES
const wbLive = j(workbuddyLive);
check(
  "workbuddy: our entry in the live mcp.json, in the app's own shape",
  wbLive.mcpServers["agent-on-mac"]?.command === LAUNCHER &&
    wbLive.mcpServers["agent-on-mac"]?.disabled === false,
  JSON.stringify(wbLive.mcpServers["agent-on-mac"])
);
check("workbuddy: other servers in mcp.json untouched", !!wbLive.mcpServers["someone-else"]);
const wbOut = j(workbuddyOut);
check(
  "workbuddy: stale entry removed from its OUTPUT file .mcp.json",
  !wbOut.mcpServers["agent-on-mac"],
  JSON.stringify(wbOut.mcpServers)
);
check("workbuddy: connector-proxy in .mcp.json untouched", !!wbOut.mcpServers["connector-proxy"]);

// ---- Antigravity: the empty file it ships with is writable, and the neighbour
// in the same ~/.gemini root is left alone
const ag = j(antigravityCfg);
check(
  "antigravity: registered into the empty mcp_config.json it creates on first launch",
  ag.mcpServers["agent-on-mac"]?.command === LAUNCHER,
  JSON.stringify(ag.mcpServers?.["agent-on-mac"])
);
const gem = j(geminiCfg);
check(
  "antigravity: Gemini CLI's own settings.json keeps its content and gets its own entry",
  gem.theme === "dark" && !!gem.mcpServers["someone-else"] && !!gem.mcpServers["agent-on-mac"],
  JSON.stringify(gem.mcpServers)
);

// ---- idempotence: reinstall writes nothing new and creates no extra backups
const backupsAfterFirst = () =>
  fs.readdirSync(path.dirname(claudeJson)).filter((f) => f.startsWith(".claude.json.bak-")).length;
const b1 = backupsAfterFirst();
await runAgents("install", opts);
check("reinstall is idempotent (no new backup)", backupsAfterFirst() === b1, `${b1} -> ${backupsAfterFirst()}`);

// ---- backups stay bounded across install/uninstall cycles
for (let i = 0; i < 4; i++) {
  await runAgents("uninstall", opts);
  await runAgents("install", opts);
}
check("backups stay bounded", backupsAfterFirst() <= 3, `${backupsAfterFirst()} backups`);

// ---- uninstall removes exactly ours
await runAgents("uninstall", opts);
const finalClaude = j(claudeJson);
check("uninstall: our key gone", !finalClaude.mcpServers["agent-on-mac"]);
check(
  "uninstall: other keys survive",
  finalClaude.mcpServers["some-other-tool"]?.args?.[0] === "/x/y.mjs" && finalClaude.numStartups === 42
);
const finalToml = fs.readFileSync(codexToml, "utf8");
check("uninstall: our toml table gone", !finalToml.includes("[mcp_servers.agent-on-mac]"));
check(
  "uninstall: other toml content survives",
  finalToml.includes("[mcp_servers.other]") && finalToml.includes('model = "o3"') &&
    finalToml.includes("[tui]")
);
const wbFinalLive = j(workbuddyLive);
const wbFinalOut = j(workbuddyOut);
check(
  "uninstall: workbuddy clean in both files, everyone else survives",
  !wbFinalLive.mcpServers["agent-on-mac"] && !!wbFinalLive.mcpServers["someone-else"] &&
    !wbFinalOut.mcpServers["agent-on-mac"] && !!wbFinalOut.mcpServers["connector-proxy"]
);

// ---- --agents scoping
await runAgents("install", { ...opts, agents: ["codex"] });
check(
  "--agents scopes to the named client",
  fs.readFileSync(codexToml, "utf8").includes("[mcp_servers.agent-on-mac]") &&
    !j(claudeJson).mcpServers["agent-on-mac"]
);
await runAgents("uninstall", opts);

// ---- CLI surface: help/version/typo handling, and no accidental install
const cli = (args) =>
  execFileSync("node", [path.join(ROOT, "bin", "agent-on-mac.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME },
  });
check("cli: --version prints a version", /^\d+\.\d+\.\d+/.test(cli(["--version"]).trim()));
check("cli: bare invocation prints help, not a server", cli([]).includes("用法"));
let typoRejected = false;
try {
  execFileSync("node", [path.join(ROOT, "bin", "agent-on-mac.mjs"), "install", "--agent=codex"], {
    encoding: "utf8",
    env: { ...process.env, HOME },
    stdio: "pipe",
  });
} catch (e) {
  typoRejected = /不认识的旗标/.test(String(e.stderr));
}
check("cli: misspelled flag is rejected, not silently ignored", typoRejected);
check("cli: install --help does not install", cli(["install", "--help"]).includes("用法"));

// ---- bad JSON is a REFUSAL, not a registration. A client whose config the user
// broke by hand must be left byte-identical, be reported with a ✗, and — the part
// that regressed silently before — must NOT be counted in `installed`. The outro
// banner reads that array verbatim ("已注册进这 N 个客户端"), so a refusal landing
// in it is the installer claiming to have done something it explicitly declined.
{
  const badHome = fs.mkdtempSync(path.join(os.tmpdir(), "aom-badjson-"));
  const zcodeCfg = path.join(badHome, ".zcode", "cli", "config.json");
  write(zcodeCfg, "{ 这不是 JSON");
  // a healthy neighbour in the same run: one bad config must not cost the others
  write(path.join(badHome, ".kimi", "config.json"), { mcpServers: {} });
  const res = await runAgents("install", { ...opts, home: badHome, agents: ["zcode", "kimi"] });
  check(
    "bad JSON: the refused client is NOT counted as installed",
    !res.installed.includes("zcode"),
    JSON.stringify(res.installed)
  );
  check("bad JSON: the refused client is reported in failed", res.failed.includes("zcode"), JSON.stringify(res.failed));
  check("bad JSON: the healthy neighbour still gets registered", res.installed.includes("kimi"), JSON.stringify(res.installed));
  check(
    "bad JSON: the broken file is left byte-identical",
    fs.readFileSync(zcodeCfg, "utf8") === "{ 这不是 JSON",
    fs.readFileSync(zcodeCfg, "utf8")
  );
  fs.rmSync(badHome, { recursive: true, force: true });
}

// ---- --agents help text is a HAND-WRITTEN id table. Add a client, forget this
// list, and the user has no way to install or remove that one on its own — he
// cannot guess the id. Checked against the real ids buildAgents produces.
{
  const listed = (FLAGS_USAGE.match(/--agents=a,b[\s\S]*?--no-agents/) || [""])[0]
    .split(/[\s、，,]+/)
    .filter((w) => /^[a-z][a-z-]+$/.test(w));
  const all = buildAgents({
    home: path.join(HOME, "definitely-empty"),
    platform: "linux",
    serverPath: SERVER,
    mcpLauncher: LAUNCHER,
  }).map((a) => a.id);
  const missing = all.filter((id) => !listed.includes(id));
  check(
    "--help lists every agent id (a missing one cannot be installed on its own)",
    missing.length === 0 && all.length > 0,
    missing.length ? `missing: ${missing.join(",")}` : `${all.length} ids`
  );
}

// ---- `--help` must PRINT and stop. It used to parse flags.help and then ignore
// it, so `node scripts/install.mjs --help` fell through to the default mode and
// ran a full install: compiled the helper, overwrote ~/.agent-on-mac/runtime, and
// rewrote every agent config on the machine. Asking for help is not consent.
// Proven by fingerprinting both sides: a throwaway HOME (where an accidental
// install would land) and the developer's REAL state dir and client configs.
{
  const helpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aom-help-"));
  // recursive fingerprint: names + sizes + mtimes, so a rewritten file shows up
  // even when it keeps its length
  const fingerprint = (dir) => {
    const out = [];
    const walk = (p, rel) => {
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        return;
      }
      out.push(`${rel}|${st.isDirectory() ? "d" : st.size}|${st.mtimeMs}`);
      if (st.isDirectory() && !st.isSymbolicLink())
        for (const e of fs.readdirSync(p).sort()) walk(path.join(p, e), `${rel}/${e}`);
    };
    walk(dir, "");
    return out.join("\n");
  };
  const realData = path.join(REAL_HOME, ".agent-on-mac");
  const beforeData = fingerprint(realData);
  const beforeCfgs = Object.fromEntries(GUARDED.map((f) => [f, readOr(f)]));
  const out = execFileSync("node", [path.join(ROOT, "scripts", "install.mjs"), "--help"], {
    encoding: "utf8",
    env: { ...process.env, HOME: helpHome },
  });
  check("--help: prints the usage text", /用法：/.test(out) && /--agents=a,b/.test(out), out.split("\n")[0]);
  check(
    "--help: prints nothing but help (no install banner, no ✓/✗ lines)",
    !/agent-on-mac 安装|✓|✗/.test(out),
    out.slice(0, 120)
  );
  check("--help: writes nothing into the HOME it was handed", fs.readdirSync(helpHome).length === 0, fs.readdirSync(helpHome).join(","));
  check("--help: the real ~/.agent-on-mac is byte-for-byte unchanged", fingerprint(realData) === beforeData);
  const movedCfgs = GUARDED.filter((f) => readOr(f) !== beforeCfgs[f]);
  check("--help: no real client config was touched", movedCfgs.length === 0, movedCfgs.join(", ") || "clean");
  fs.rmSync(helpHome, { recursive: true, force: true });
}

// ---- uninstall removes OUR runtime and keeps what the user produced with it.
// The old removeData was one rmSync over the whole state dir: traces, config,
// per-client state and session records all went with it, unasked and
// unrecoverable. Uninstall means "take back what I installed", not "burn what
// you made". What it keeps it must also NAME — "some files remain" is not
// something a user can act on.
{
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-data-"));
  write(path.join(dataDir, "runtime", "mcp", "server.mjs"), "// ours");
  write(path.join(dataDir, "runtime", "bin", "axd"), "binary");
  write(path.join(dataDir, "mcp-launcher.sh"), "#!/bin/sh\n");
  write(path.join(dataDir, "front-gate", "hosts.json"), "{}");
  write(path.join(dataDir, "last-inject.json"), "{}");
  write(path.join(dataDir, "traces", "t1.jsonl"), "{}\n");
  write(path.join(dataDir, "agents", "claude-code.json"), "{}");
  write(path.join(dataDir, "config.json"), "{}");
  write(path.join(dataDir, "session-4242-abcd.json"), "{}");

  const cls = classifyData(dataDir);
  check(
    "classify: runtime + launcher + helper state are ours",
    ["runtime", "mcp-launcher.sh", "front-gate", "last-inject.json"].every((n) => cls.ours.includes(n)),
    cls.ours.join(",")
  );
  check(
    "classify: traces / config / agents / session records are the user's",
    ["traces", "agents", "config.json", "session-4242-abcd.json"].every((n) => cls.theirs.includes(n)),
    cls.theirs.join(",")
  );

  const said = [];
  const realLog = console.log;
  console.log = (...a) => said.push(a.join(" "));
  try {
    removeData(false, dataDir);
  } finally {
    console.log = realLog;
  }
  const report = said.join("\n");
  check("uninstall: our runtime is gone", !fs.existsSync(path.join(dataDir, "runtime")));
  check("uninstall: our launcher is gone", !fs.existsSync(path.join(dataDir, "mcp-launcher.sh")));
  check("uninstall: helper's own coordination state is gone", !fs.existsSync(path.join(dataDir, "front-gate")));
  check("uninstall: the user's traces survive", fs.existsSync(path.join(dataDir, "traces", "t1.jsonl")));
  check("uninstall: the user's config survives", fs.existsSync(path.join(dataDir, "config.json")));
  check("uninstall: the user's per-client state survives", fs.existsSync(path.join(dataDir, "agents", "claude-code.json")));
  check("uninstall: the user's session records survive", fs.existsSync(path.join(dataDir, "session-4242-abcd.json")));
  check(
    "uninstall: what is kept is named, not just counted",
    ["traces", "config.json", "agents", "session-4242-abcd.json"].every((n) => report.includes(n)),
    report.slice(-300)
  );
  check("uninstall: the report says how to remove the rest by hand", report.includes(`rm -rf ${dataDir}`), report.slice(-200));

  // --keep-data keeps everything, including our runtime
  const keepDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-keep-"));
  write(path.join(keepDir, "runtime", "mcp", "server.mjs"), "// ours");
  const kept = [];
  console.log = (...a) => kept.push(a.join(" "));
  try {
    removeData(true, keepDir);
  } finally {
    console.log = realLog;
  }
  check("--keep-data still keeps our runtime too", fs.existsSync(path.join(keepDir, "runtime", "mcp", "server.mjs")));
  check("--keep-data says so", kept.join("").includes("--keep-data"), kept.join(""));

  // a state dir holding nothing but ours goes away entirely
  const onlyOurs = fs.mkdtempSync(path.join(os.tmpdir(), "aom-onlyours-"));
  write(path.join(onlyOurs, "runtime", "mcp", "server.mjs"), "// ours");
  write(path.join(onlyOurs, "mcp-launcher.sh"), "#!/bin/sh\n");
  console.log = () => {};
  try {
    removeData(false, onlyOurs);
  } finally {
    console.log = realLog;
  }
  check("a state dir with nothing of the user's in it is removed entirely", !fs.existsSync(onlyOurs));

  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(keepDir, { recursive: true, force: true });
}

// ---- the Windows launcher is a .cmd parsed by cmd.exe, byte by byte, in the
// system OEM code page. These four rules are cmd's rules, not the host's, so
// they are asserted on every platform from the pure body function.
{
  const body = winLauncherBody(
    "C:\\Users\\张三\\.agent-on-mac\\runtime\\bin\\axd.exe",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\张三\\.agent-on-mac\\runtime\\mcp\\server.mjs"
  );
  const lines = body.split("\r\n");
  // @echo off must be FIRST: anything above it gets echoed onto stdout, and
  // stdout is the MCP transport — one echoed line is an unparseable "JSON"
  check("win launcher: first line is @echo off", lines[0] === "@echo off", JSON.stringify(lines[0]));
  const chcpAt = lines.findIndex((l) => /^chcp 65001 >nul$/.test(l));
  // chcp only affects the lines AFTER it (cmd reads the file line by line), so
  // it has to precede every line carrying a path — otherwise a Chinese user name
  // gets mangled by GBK, separator bytes and all, and node cannot find server.mjs
  const pathAt = lines.findIndex((l) => l.includes("\\.agent-on-mac\\") || l.includes("node.exe"));
  check("win launcher: carries chcp 65001", chcpAt > 0, body);
  check("win launcher: chcp comes before any line with a path", chcpAt >= 0 && pathAt > chcpAt, `chcp@${chcpAt} path@${pathAt}`);
  // chcp prints "Active code page: 65001" — onto the MCP transport, if not redirected
  check("win launcher: chcp's own output is redirected away", /chcp 65001 >nul/.test(body), body);
  // CRLF throughout: cmd.exe gives no documented guarantee for LF-only .cmd files
  check("win launcher: CRLF line endings throughout", !/[^\r]\n/.test(body), JSON.stringify(body.slice(0, 40)));
  // everything before chcp must decode identically in any code page
  check(
    "win launcher: every byte before chcp is ASCII",
    [...lines.slice(0, chcpAt + 1).join("")].every((c) => c.charCodeAt(0) < 128),
    lines.slice(0, chcpAt + 1).join(" / ")
  );
}

// ---- the safety net itself is an assertion, checked last
const leaked = GUARDED.filter((f) => {
  const now = readOr(f);
  if (f === LIVE_WRITTEN)
    // live-written file: our entry must be value-identical, and no sandbox path
    // may appear anywhere in it (a leaked `claude mcp add` always writes the
    // throwaway HOME into the entry)
    return entrySnapshot(now) !== REAL_ENTRY_BEFORE[f] || (now || "").includes(HOME);
  return now !== REAL_SNAPSHOT[f];
});
check(
  "SAFETY: real configs untouched by this run",
  leaked.length === 0,
  leaked.length ? `${leaked.join(", ")} — investigate before shipping` : "clean"
);

fs.rmSync(HOME, { recursive: true, force: true });
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
