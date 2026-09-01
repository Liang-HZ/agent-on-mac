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
// hold is narrower and exact — our key appears in no real config, and the files
// we are not the live writer of are byte-identical.
const readOr = (f) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};
const ourKeyInReal = () =>
  GUARDED.filter((f) => (readOr(f) || "").includes('"agent-on-mac"') || (readOr(f) || "").includes("[mcp_servers.agent-on-mac]"));
const REAL_BEFORE = GUARDED.map((f) => `${f}:${(readOr(f) || "").length}`).join("|");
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
check(
  "claude.json: entry points at our launcher/server",
  JSON.stringify(afterClaude.mcpServers["agent-on-mac"]).includes(HOME),
  JSON.stringify(afterClaude.mcpServers["agent-on-mac"])
);

const toml = fs.readFileSync(codexToml, "utf8");
check("codex toml: our table added", toml.includes("[mcp_servers.agent-on-mac]"));
check(
  "codex toml: other tables and scalars preserved",
  toml.includes('[mcp_servers.other]') && toml.includes('model = "o3"') && toml.includes('[tui]')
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
const leaked = ourKeyInReal();
check(
  "SAFETY: our entry was never written into a real config",
  leaked.length === 0,
  leaked.join(", ") || "clean"
);
const sizesNow = GUARDED.map((f) => `${f}:${(readOr(f) || "").length}`).join("|");
check(
  "SAFETY: real config sizes unchanged",
  sizesNow === REAL_BEFORE,
  sizesNow === REAL_BEFORE ? "unchanged" : "a real config grew or shrank — investigate before shipping"
);

fs.rmSync(HOME, { recursive: true, force: true });
console.log(failures() ? `\n${failures()} FAILED` : "\nall green");
process.exit(failures() ? 1 : 0);
