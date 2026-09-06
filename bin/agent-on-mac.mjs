#!/usr/bin/env node
// npx agent-on-mac <子命令> —— npm 安装路径的统一入口。
//
// git 克隆的用户仍然可以直接 node scripts/install.mjs（--check/--uninstall），
// 两个入口走的是同一个 run()，行为一致。
//
// 裸跑（不带参数）给的是帮助，不是 MCP server：人在终端里好奇跑一下 npx
// agent-on-mac，不该得到一个默默等 stdin 的进程。要 server 用 serve 子命令。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const cmd = argv[0];
const IS_WIN = process.platform === "win32";

// 帮助里的「装完还差什么」必须按平台说实话：
//   macOS 走 Accessibility，那是一个用户必须亲手去系统设置里勾的开关，不说就等于没装完；
//   Windows 走 UI Automation，它**不需要任何授权**——照抄那段辅助功能指引会让人
//   去隐私设置里找一个不存在的开关，找不到就以为自己装错了。
const AFTER_INSTALL = IS_WIN
  ? `装完不需要再给任何系统授权：Windows 的 UI Automation 不像 macOS 的辅助功能那样要人工开关。
两处天然够不着的地方（不是权限问题）：以管理员身份运行的窗口要宿主同样提权才驱动得了；
UAC 提权框和登录屏属于安全桌面，任何用户态自动化都碰不到。
重启 agent 客户端后，desktop_* 工具就会出现在它的工具列表里。`
  : `装完还差一步手动的：到「系统设置 → 隐私与安全性 → 辅助功能」给宿主 App 打开开关
（终端里用 Claude Code 就给终端，用桌面版就给那个 App），然后重启该 App。
辅助功能是唯一必需的权限；屏幕录制只影响 desktop_screenshot，可以不给。`;

const USAGE = `agent-on-mac — 让 AI agent 操作你桌面上的任意${IS_WIN ? " Windows " : " macOS "}应用

用法：npx agent-on-mac <子命令>

子命令：
  install     安装：编译 helper、同步运行时到 ~/.agent-on-mac、
              注册到本机检测到的 agent（Claude Code / Claude Desktop / Codex / Trae /
              Qoder / Kimi / Gemini / Antigravity / ZCode / opencode …）。
              旗标：--yes 跳过逐个确认；--agents=claude-code,antigravity 只注册这些
                    （id 拼错会当场列出全部可选值）；
                    --no-agents 跳过 agent 注册
  check       自检：逐项检查装好没有（含真的把 server 拉起来跑一次），不改任何东西
  uninstall   卸载：摘掉各客户端里我们那个键（改前有备份，文件其余内容不动），
              删掉运行时与启动器。你用它产生的东西（traces/、config.json、agents/、
              session-*.json）一概保留并逐项点名，不代你删。
              旗标：--keep-data 连运行时也保留，整个 ~/.agent-on-mac 原样不动
  serve       以 stdio 方式启动 MCP server（agent 配置里可用 "npx -y agent-on-mac serve"
              当命令，不依赖固定安装路径）
  help        显示本帮助（install / check / uninstall 后面加 --help 也是）
  --version   显示版本

${AFTER_INSTALL}
`;

if (cmd === "--version" || cmd === "-v" || cmd === "version") {
  console.log(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
} else if (cmd === "install" || cmd === "check" || cmd === "uninstall") {
  const { run, parseFlags } = await import("../scripts/install.mjs");
  const flags = parseFlags(argv.slice(1));
  // 拼错的旗标不能当没看见：`--agent=kimi`（少个 s）静默变成「注册全部」是最糟的意外；
  // `install --help` 同理——问帮助的人不该收获一次真实安装
  if (flags.help) {
    console.log(USAGE);
  } else if (flags.unknown.length) {
    console.error(`不认识的旗标：${flags.unknown.join(" ")}\n`);
    console.error(USAGE);
    process.exit(1);
  } else {
    process.exit(await run(cmd, flags));
  }
} else if (cmd === "serve") {
  // server.mjs 在 import 时就开始服务（读 stdin），import 即启动
  await import("../mcp/server.mjs");
} else if (cmd === undefined || cmd === "help" || cmd === "-h" || cmd === "--help") {
  console.log(USAGE);
} else {
  console.error(`不认识的子命令：${cmd}\n`);
  console.error(USAGE);
  process.exit(1);
}
