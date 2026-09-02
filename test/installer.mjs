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

const detected = buildAgents(opts).filter((a) => a.detected).map((a) => a.id);
check("detects the seeded clients", detected.includes("codex") && detected.includes("claude-code"), detected.join(","));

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
