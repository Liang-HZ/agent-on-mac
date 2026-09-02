// 编译 helper —— 按平台分发到各自的构建脚本。
//
// 为什么要多这一层：package.json 里原来直接写 "./scripts/build.sh"。npm 在 Windows 上
// 用 cmd.exe 跑 scripts 字段，那一行既不是 cmd 认识的命令，报错也只是一句
// "'.' 不是内部或外部命令"——看不出「这是平台不对」，更看不出该跑哪个脚本。
// 分发器让 `npm run build` 在两个平台上都是同一句话，并且在第三个平台上说人话。
//
// 两边的构建脚本本身一个字不改（build.sh 归 macOS，build.ps1 归 Windows，
// 各自被各自平台的人维护），这里只负责挑一个并把它的输出原样透传。

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// stdio: "inherit" —— 编译器的报错要原样落到用户的终端里。包一层就意味着
// 「csc 说第 47 行少个分号」变成「构建失败」，排障从一秒钟变成十分钟。
const run = (file, args) =>
  spawnSync(file, args, { stdio: "inherit", cwd: ROOT, windowsHide: true });

let r;
if (process.platform === "darwin") {
  r = run("/bin/sh", [path.join(ROOT, "scripts", "build.sh")]);
} else if (process.platform === "win32") {
  // -NoProfile：用户的 $PROFILE 里可能有 Set-StrictMode、代理设置、甚至交互式提示，
  //   构建不该受它影响，也不该被它挂住。
  // -ExecutionPolicy Bypass：默认策略（RemoteSigned/Restricted）会拒绝跑未签名的 .ps1，
  //   而这个脚本就在用户自己的仓库里。Bypass 只作用于这一个子进程，不改机器的策略。
  // -File 而不是 -Command：路径里有空格时 -Command 会被重新分词（本仓库的路径就带空格）。
  r = run("powershell", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(ROOT, "scripts", "build.ps1"),
  ]);
} else {
  console.error(
    `不支持的平台：${process.platform}。\n` +
      "helper 驱动的是各自系统的原生无障碍接口——macOS 的 Accessibility / CGEvent，\n" +
      "Windows 的 UI Automation。Linux 上没有对应实现，也就没有可编译的东西。"
  );
  process.exit(1);
}

// spawnSync 起不来（找不到 sh / powershell）时 status 是 null，error 里才有原因
if (r.error) {
  console.error(`构建脚本起不来：${r.error.message}`);
  process.exit(1);
}
if (r.status !== 0) process.exit(r.status ?? 1);

// 测试用的 fixture 也一起编出来。
// 分开建的话，新克隆的人跑 `npm test` 会在受控对照那一套上直接失败——
// 而那恰恰是唯一能证明「拦截真的发生过」的套件，最不该因为缺个 exe 就跑不了。
// 失败不致命：fixture 只影响测试，不影响 MCP server 本身能不能用。
if (process.platform === "win32") {
  const f = spawnSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "build-fixtures.ps1")],
    { stdio: "inherit", cwd: ROOT, windowsHide: true }
  );
  if (f.status !== 0) {
    console.error("（fixture 没建成——test/win-custody.mjs 会跳过；helper 本身不受影响）");
  }
}
process.exit(0);
