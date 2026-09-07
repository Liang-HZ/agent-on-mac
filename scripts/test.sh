#!/bin/bash
# Run every suite in order. Suites share real apps, so each one starts from a
# clean slate — a leftover fixture process or TextEdit window from the previous
# suite is enough to make the next one fail.
#
# TWO MODES, because most of this suite has no business taking the machine away
# from whoever is using it:
#
#   ./scripts/test.sh          full run. Includes the suites that MUST hold the
#                              foreground, and says so before it starts.
#   ./scripts/test.sh --bg     background-safe subset only. Nothing in it ever
#                              becomes frontmost, so you can keep working.
#
# Measured foreground occupancy (sampled every 250ms across a run): the full set
# used to sit in front for ~64% of its wall time. Most of that was accidental —
# three suites launched the fixture as a REGULAR app out of habit and were moved
# to accessory, going 89%/92%/46% -> 0%/0%/0% with every assertion intact.
#
# What genuinely needs the front, and why it cannot be fixed away:
#   takeover, tapstall — they assert that the USER's keystrokes are suppressed,
#                        and that block is scoped by design to "the locked app is
#                        frontmost". Not in front, and the thing under test does
#                        not happen at all.
#   e2e                — drives real TextEdit/Calculator, and document-level
#                        shortcuts (cmd+s) require micro-activation by macOS.
#
# The full run stays the DEFAULT on purpose. Making --bg the default would mean
# the safety-critical suites quietly stop running for anyone who just types
# `npm test`, which is exactly how a keyboard block ships broken.
set -uo pipefail
cd "$(dirname "$0")/.."
REPO="$PWD"

[ -x bin/axd ] || ./scripts/build.sh

# ---------------------------------------------------------------------------
# PREFLIGHT
#
# Everything below runs before the first suite, and exists because of one day:
# 2026-09-01, when thirteen suites went red at once with `no_windows: aom-fixture
# … exposes none of them`, stayed red for minutes, and went green again with the
# code untouched. Hours went into the code. The code was fine.
#
# The rule these three checks share: a run that cannot produce a trustworthy
# result must say so and stop, not produce an untrustworthy one. A red suite is a
# claim about the product, and a claim the environment forced is a false one.
#
# What each check rests on differs, and the difference is worth keeping straight:
#   lock (1)     MEASURED that day, and reproduced: a second run in a sibling
#                worktree, and a direct demonstration that one run's cleanup kills
#                the other's fixtures. See test/axflake.mjs and the commit message.
#   session (2)  the lock-screen failure was observed on 2026-08-31, but was NOT
#                reproduced here — reproducing it honestly means taking the
#                machine away from whoever is using it. The system log for
#                2026-09-01 11:30–12:20 shows no lock, screensaver or display
#                sleep at all, so it was NOT that day's cause. This check is
#                defensive; only its handling is covered by tests, via a seam.
#   stale (3)    reproduced directly: a leftover fixture is found and killed, and
#                a running axd is correctly left alone.
# ---------------------------------------------------------------------------

# --- 1. one run per machine -------------------------------------------------
# Two runs in parallel do not merely go slower. They share one WindowServer, one
# process-name space and — since the fixtures are addressed BY NAME — one set of
# targets: the second run's fixture refuses to start ("already running"), and the
# assertions of both resolve the name to whichever process the list yields first.
# (The cleanup below no longer kills by name — it only reaps ppid==1 orphans, see
# test/lib/procs.mjs — so a parallel run's fixtures are safe from it. The lock is
# still needed for the name collisions and for the session-level front gate, which
# is a single list shared by the whole login session.)
#
# Measured that day, from the system log: a run in this checkout overlapped a run
# in a sibling worktree (aom-query-seam-hittest) for several minutes; both were
# launching aom-fixture / aom-blindwindows / aom-seamfixture against the same
# WindowServer and the same process names.
#
# The lock is a directory because mkdir is atomic everywhere this runs, and it
# lives at a FIXED path rather than under $TMPDIR so that two checkouts of this
# repo — which is exactly the case that bit — cannot each get their own. A lock
# whose owner is gone is taken over: a stale lock that blocks every future run
# would be worse than no lock.
#
# (A concurrency lock was independently in progress in the main checkout when
# this was written; the idea that a lock is needed at all is theirs. This is a
# separate implementation, and adds the wait rather than failing outright.)
LOCK="/tmp/agent-on-mac-test.lock"
LOCK_WAIT_S="${AOM_TEST_LOCK_WAIT_S:-180}"
lock_held=0
waited=0
while [ "$lock_held" = "0" ]; do
  if mkdir "$LOCK" 2>/dev/null; then
    lock_held=1
    break
  fi
  OWNER=$(cat "$LOCK/pid" 2>/dev/null || echo "")
  OWNER_WHERE=$(cat "$LOCK/where" 2>/dev/null || echo "unknown checkout")
  if [ -z "$OWNER" ] || ! kill -0 "$OWNER" 2>/dev/null; then
    echo "preflight: taking over a stale lock (pid ${OWNER:-unknown} from $OWNER_WHERE is gone)"
    rm -rf "$LOCK"
    continue
  fi
  if [ "$waited" = "0" ]; then
    echo "preflight: another test run holds the machine — pid $OWNER, in $OWNER_WHERE."
    echo "  Running two at once makes them kill each other's fixtures; the failures that"
    echo "  come out of that are about the collision, not about the product."
    echo "  Waiting up to ${LOCK_WAIT_S}s for it to finish. (Ctrl-C to give up;"
    echo "  if you are certain that run is gone: rm -rf $LOCK)"
  fi
  if [ "$waited" -ge "$LOCK_WAIT_S" ]; then
    echo "preflight: gave up after ${LOCK_WAIT_S}s — the other run (pid $OWNER) is still going."
    echo "  Nothing was run. This is not a test failure."
    exit 2
  fi
  sleep 5
  waited=$((waited + 5))
done
echo $$ > "$LOCK/pid"
echo "$REPO" > "$LOCK/where"
trap 'rm -rf "$LOCK"' EXIT INT TERM
[ "$waited" -gt 0 ] && echo "preflight: lock acquired after ${waited}s."

# --- 2. the screen must be unlocked -----------------------------------------
# With the screen locked (or this login session off the console), WindowServer
# stops serving the accessibility tree: EVERY app reads as empty and region
# screenshots fail. A run started into that state does not test anything — it
# produces a wall of red that describes the lock screen.
#
# axd answers this in one round trip; `axUsable` is false exactly when the tree
# cannot be trusted, and `axUnusableReason` says which of the two it is.
AX_HEALTH=$(echo '{"id":1,"cmd":"health"}' | ./bin/axd 2>/dev/null)
case "$AX_HEALTH" in
  *'"axUsable":false'*|*'"axUsable": false'*)
    echo "preflight: ENVIRONMENT UNAVAILABLE — the accessibility tree is not being served."
    echo "$AX_HEALTH" | tr ',' '\n' | grep -i 'axUnusableReason\|screenLocked\|sessionOnConsole'
    echo "  Unlock the screen (and make sure this session holds the console), then run again."
    echo "  Nothing was run. This is not a test failure."
    exit 3
    ;;
  "")
    echo "preflight: bin/axd did not answer a health check — build is broken or accessibility"
    echo "  is not granted. Nothing was run."
    exit 3
    ;;
esac

# --- 3. no leftover fixtures ------------------------------------------------
# A fixture that survived an aborted run keeps its window on screen and its name
# in the process table. The next run's `desktop_query {app:"aom-fixture"}` then
# resolves the name to whichever process the list yields first, while the window
# the assertions are about belongs to the other one — a red in a place unrelated
# to what is being tested. One of these was carrying "Steal Front Repeatedly",
# which also eats the foreground the FG suites need.
#
# The kill is deliberately timid. THREE conditions must ALL hold, because a false
# positive here kills something of the user's — or of another agent session:
#   * the executable's basename starts with `aom-`, and
#   * its full path ends in `/bin/<that name>` — every fixture is built by a suite
#     into its own checkout's bin/, and
#   * ppid == 1 — nobody is claiming it. 名字对、路径对都不够：这台机器上可以同时
#     有别的会话在跑同名 fixture，而它们的父进程还活着。「上一轮残留」的准确判据
#     是**没有活着的父进程**（同一条判据在 test/lib/procs.mjs 里，node 侧共用）。
# axd is excluded by name even though it lives there too: a running helper may
# belong to the user's live agent session, and killing it is not ours to do.
STALE=$(ps -Ao pid=,ppid=,comm= | awk '
  $2 == 1 {
    pid = $1
    # The path is everything after pid+ppid, spaces and all — $3 alone would
    # truncate a checkout living under a directory with a space in its name and
    # then fail the /bin/ test, which fails SAFE (nothing killed) but silently.
    path = $0
    sub(/^[ \t]*[0-9]+[ \t]+[0-9]+[ \t]+/, "", path)
    n = split(path, parts, "/")
    name = parts[n]
    if (name !~ /^aom-/) next
    if (name == "axd") next
    if (path != "" && index(path, "/bin/" name) != length(path) - length("/bin/" name) + 1) next
    print pid "\t" path
  }')
if [ -n "$STALE" ]; then
  echo "preflight: leftover fixture process(es) from an earlier run — killing:"
  echo "$STALE" | sed 's/^/  /'
  STALE_PIDS=$(echo "$STALE" | cut -f1 | tr '\n' ' ')
  kill $STALE_PIDS 2>/dev/null
  sleep 1
  # SIGTERM is enough for an AppKit app that is not wedged; a wedged one is
  # exactly the kind that eats the next run, so it does not get to stay.
  kill -9 $STALE_PIDS 2>/dev/null
  sleep 1
fi

# --- 4. no fixture names in the REAL config -------------------------------
# 一条 `app_consent.allow: ["aom-fixture"]` 会**抢在测试缝前面短路整个闸门**
# （判定顺序 deny → allow 直接放行 → 会话授权 → 询问，测试缝在最后一层）。
# 闸门于是看起来一直是过的，而测试缝哪天坏了不会有任何人发现——一整类断言会静静地
# 什么都不验。2026-09-03 在这台机器上真的出现过一条，是人肉眼发现的。
#
# 判据是「`aom-` 前缀的条目出现在真实 config.json 的任何名单里」：所有 fixture 都叫
# aom-*，而没有任何一个真实应用叫这个名字。这里只报不改——真实配置属于用户，跑测脚本
# 无权改写它；红了由人删掉那一条。
STATE_DIR="${AGENT_ON_MAC_STATE_DIR:-$HOME/.agent-on-mac}"
CONFIG="$STATE_DIR/config.json"
if [ -f "$CONFIG" ]; then
  BAD=$(node -e '
    const fs=require("fs");
    let root; try { root = JSON.parse(fs.readFileSync(process.argv[1],"utf8")); } catch { process.exit(0); }
    const hits=[];
    (function walk(node, path){
      if (Array.isArray(node)) return node.forEach((v,i)=>walk(v, path));
      if (node && typeof node === "object") return Object.entries(node).forEach(([k,v])=>walk(v, path?path+"."+k:k));
      if (typeof node === "string" && /^aom-/i.test(node.trim())) hits.push(path+": "+node);
    })(root, "");
    if (hits.length) console.log(hits.join("\n"));
  ' "$CONFIG" 2>/dev/null)
  if [ -n "$BAD" ]; then
    echo "preflight: TEST FIXTURE NAMES IN THE REAL CONFIG — $CONFIG"
    echo "$BAD" | sed 's/^/  /'
    echo "  一条 aom-* 的 allow 会抢在测试缝前面短路整个同意闸门（deny → allow 直接放行 →"
    echo "  会话授权 → 询问），于是闸门看起来一直是过的，测试缝坏了也没人知道。"
    echo "  删掉上面那几条再跑。Nothing was run."
    exit 4
  fi
fi

# --- 5. leftover helpers reparented to launchd ------------------------------
# ppid=1 的遗留 axd 参与共享注册表和面板宿主选举，会把面板断言染成不相干的红。
# 只报，不杀：其中一部分**杀不掉**——本机量到过七个状态为 `UE` 的（E=已在退出流程中，
# U=卡在不可中断的内核等待），SIGKILL 对这种状态无效，只能等内核调用释放或重启。
# 它们那时也不再执行代码（装不了 tap、画不了面板、写不了文件），所以不阻断跑测；
# 但一个状态**不是** UE 的遗留 axd 是活的，会真的参与选举，值得人看一眼。
ORPHANS=$(ps -Ao pid=,ppid=,stat=,comm= | awk '
  $2 == 1 {
    path = $0
    sub(/^[ \t]*[0-9]+[ \t]+[0-9]+[ \t]+[^ \t]+[ \t]+/, "", path)
    n = split(path, parts, "/"); name = parts[n]
    if (name != "axd" && name !~ /^aom-/) next
    print "  pid " $1 " stat " $3 "  " path
  }')
if [ -n "$ORPHANS" ]; then
  echo "preflight: 遗留的、已被 launchd 收养（ppid=1）的 helper / fixture 进程："
  echo "$ORPHANS"
  echo "  它们参与共享注册表与面板宿主选举。stat 里带 E 的（如 UE）已经在退出流程中且卡在"
  echo "  不可中断的内核等待里 —— SIGKILL 无效，只能等或重启；这种状态下它们不再执行代码。"
  echo "  其余的可以 kill 掉再跑。这不是失败，只是这一跑的已知污染源。"
fi

BG_ONLY=0
[ "${1:-}" = "--bg" ] && BG_ONLY=1

# Suites that never take the foreground. Keep this list honest: if a suite starts
# activating something, move it out rather than quietly degrading --bg.
#
# 一条量到的、**不能靠改代码去掉**的例外，写在这里而不是留给人自己发现：`matrix` 的只读
# 那几栈里有一格 `stage_move_back`（把窗口搬上舞台再搬回，逐位核对几何）。被测应用停在
# **自己的原生全屏 Space** 上时，这一搬必然带一次 Space 切换——`AXFullScreen = false` 在
# 非当前 Space 上直接以 -25205（settable:false）失败，只能先把它那个 Space 切成当前的；
# 而搬回去重新进全屏又会把那个 Space 切回来。也就是说这几秒里用户那个应用**必然**在前台，
# 这是 macOS 的性质，不是这一格的写法问题。代价被限制在两处：① 每一格自带前台采样列
# （`front:1翻/4322ms离开→WeCom`），量得出、赖不掉；② 只读栈跑完立刻 `restoreBaselineFront`
# 把前台还给用户那个应用——没有这一句时实测它会一直待到整轮结束（**86 秒**）。
# frontgate 在这里是**故意的**：它证明的就是「用户的前台不动」——一个必须占前台才能跑的
# 「不占前台」验收自相矛盾。它只碰自己 spawn 的挑衅 fixture 和自己 open 的应用。
BG_SUITES="smoke installer primitives overview reach seam script bgpointer e2e-controls resilience efficiency trace tiering destructive contention continuity untrusted appconsent axflake web stage matrix frontgate axgeom keyfence blindlocks procstate sections effect pipinput"
FG_SUITES="e2e takeover tapstall multidisplay focus intercept keyhold"

if [ "$BG_ONLY" = "1" ]; then
  SUITES="$BG_SUITES"
  echo "background-safe suites only — nothing here takes the foreground."
  echo "SKIPPING: $FG_SUITES (they must hold the front to test what they test)."
  echo "Run ./scripts/test.sh with no arguments before shipping."
else
  SUITES="$BG_SUITES $FG_SUITES"
  # Say it before it happens, not after the user has already lost their typing.
  echo "full run: $FG_SUITES will take over the foreground for roughly two minutes."
  echo "Use ./scripts/test.sh --bg (npm run test:bg) if you need to keep working."
  # Suites read this to decide whether an assertion that requires the front may
  # run or must skip — see continuity's overlay check.
  export AGENT_ON_MAC_TEST_FOREGROUND=1
fi

# 套件之间收残留。**只收孤儿**（ppid == 1），判据和实现都在 test/lib/procs.mjs 里，
# node 侧的每一个套件用的是同一份。
#
# 原来这里是一串 `pkill -x/-f <名字>`。按名字杀有两条实测代价：
#   · 这台机器上可能同时有别的 agent 会话在跑同名 fixture（甚至就是同一个检出），
#     一串 pkill 会把人家正在托管的那个 SIGTERM 掉——报出来是「fixture 无痕自退」，
#     查起来像产品缺陷（docs/MATRIX-notes.md 第八节）。
#   · 并行的另一跑正在用的 `aom-fsample` / `aom-provoke` 也会被扫掉，于是那一跑的
#     采样器一行都不输出，判据全成 NaN（test/frontgate.mjs 头注释里的现场）。
# 「上一轮残留」的准确判据是**没有活着的父进程**，不是「名字像」。
#
# 名单本身要全：fixture 会拒绝「已经有同名实例在跑」（exitIfAnotherInstanceIsRunning），
# 所以一个活过自己套件的残留会让下一轮那个套件的 fixture 直接起不来——报出来是几条
# 不相干的断言红，不是"fixture 没起来"。
#   aom-fixture{,-b,-c,-stage}  各套件的主 fixture 与它的副本
#   aom-wedged                  axflake 的那个按设计卡住主线程几十秒的，活过套件会让
#                               下一个套件的读全部超时，长得和这条分支要修的 bug 一样
#   aom-provoke / aom-fsample   frontgate 的挑衅 fixture（每 300ms 抢一次前台）与采样器
#   aom-seam* / aom-remote*     接缝那几个
#   aom-sections                侧门子树那个（自报 AXSections 的窗口）
#   aom-inert                   「答应了不做事」那个（自绘控件 / 不可操作节点 / 散文本）
#   aom-fixture-pip             画中画转发那套搬上舞台的那扇窗
#   aom-stagealert              开在舞台上的「外来对话框」——活过套件会一直挡在舞台上
#   AomScriptable               Automation 授权闸那一段自己造的、有脚本字典的最小 .app
cleanup() {
  node test/lib/procs.mjs reap \
    aom-fixture aom-fixture-b aom-fixture-c aom-fixture-stage aom-cover aom-dragprobe \
    aom-blindwindows aom-wedged aom-provoke aom-provoke-a aom-provoke-b aom-fsample \
    aom-seamfixture aom-seamchild aom-remoteseam aom-remoterender \
    aom-sections aom-inert aom-fixture-pip aom-stagealert AomScriptable 2>/dev/null
  osascript -e 'tell application "TextEdit" to close every window saving no' \
            -e 'tell application "TextEdit" to quit' 2>/dev/null
  sleep 1.2
}

# A failing run has to say WHICH suite failed. Reporting only a count means the
# information exists exactly once — in scrollback — and a run captured through
# `| tail` (or a CI job that keeps the last N lines) loses it entirely. That
# happened: a red run whose failing suite could not be identified afterwards, and
# two clean re-runs that proved nothing about it.
LOGDIR="${TMPDIR:-/tmp}/agent-on-mac-test-$$"
mkdir -p "$LOGDIR"
failed=0
failed_names=""
# 跳过必须和失败一样被数出来。跳过不是绿：环境条件（有人在用机器、前台没拿到、
# 守卫拒绝注入）会让**整段**用例静默不跑，而套件照样打印 "all passed"，全量照样
# 打印 "all suites green"。实测过一次：intercept 紧跟在 takeover 后面跑，上一个
# 套件自己注入的合成事件把空闲门槛顶住，于是它整段拦截用例一条没跑，输出是绿的。
# 一次什么都没验的全绿比一条红危险得多，因为没人会去查一条绿。
skipped_total=0
skipped_names=""
# 一个套件跑完之后**不能**再有别人握着它的 stderr。
#
# 原来这里是 `node test/$suite.mjs 2>&1 | tee "$LOGDIR/$suite.log"`。管道有一条隐蔽的
# 依赖：`tee` 要等**写端全部关闭**才收到 EOF 才退出，而 helper（`bin/axd`）是以
# `stdio[2]="inherit"` 起的——它继承的正是这根管子的写端。于是只要有一个 helper 活过了
# 自己的套件，`tee` 就永远等下去，`for` 循环卡死在两个套件之间，**没有任何报错**。
#
# 实测（2026-09-05 全量第四遍）：takeover 跑完打出 `0 failure(s), 0 skipped` 之后整跑
# 停住三分多钟；`lsof` 显示孤儿 axd（pid 50821，ppid=1）的 fd 2 就是 `tee` 的 fd 0。
# 它对 SIGTERM 没反应（helper 的信号处理器死锁，已修，见 helper/main.swift），
# SIGKILL 掉之后 `tee` 立刻收到 EOF、整跑继续。
#
# 这里改成先写文件再 `cat`：等的是 node 自己的退出码，谁继承了那个 fd 都不影响。
# 代价是一个套件的输出要等它跑完才出现（单个套件 ≤2 分钟），换来的是「一个泄漏的
# 文件描述符再也卡不住整跑」。顺带也不再需要 `pipefail` 那一段绕路。
for suite in $SUITES; do
  cleanup
  printf '\n=== %s ===\n' "$suite"
  if node "test/$suite.mjs" > "$LOGDIR/$suite.log" 2>&1; then
    :
  else
    failed=$((failed + 1))
    failed_names="$failed_names $suite"
  fi
  cat "$LOGDIR/$suite.log"
  if grep -qE "^[0-9]+ failed|[1-9][0-9]* failure\(s\)" "$LOGDIR/$suite.log"; then
    case " $failed_names " in
      *" $suite "*) ;;
      *)
        failed=$((failed + 1))
        failed_names="$failed_names $suite"
        ;;
    esac
  fi
  # grep -c prints "0" AND exits 1 when nothing matches, so `|| echo 0` after it
  # produced "0\n0" and `[ ... -gt 0 ]` complained "integer expression expected"
  # at the end of every clean run. Only a missing log (exit 2, nothing printed)
  # needs the fallback.
  n_skipped=$(grep -cE "^SKIP" "$LOGDIR/$suite.log" 2>/dev/null)
  n_skipped=${n_skipped:-0}
  if [ "$n_skipped" -gt 0 ]; then
    skipped_total=$((skipped_total + n_skipped))
    skipped_names="$skipped_names $suite:$n_skipped"
  fi
  # A suite just went red. Before that red is allowed to stand as a statement
  # about the product, ask the machine whether it was even in a state to answer.
  # The check is only run on failure, so a green run pays nothing for it — and a
  # run that goes red because someone locked the screen halfway through now says
  # so on the spot instead of leaving thirteen suites' worth of red for a person
  # to re-derive from a system log the next day.
  case " $failed_names " in
    *" $suite "*)
      H=$(echo '{"id":1,"cmd":"health"}' | ./bin/axd 2>/dev/null)
      case "$H" in
        *'"axUsable":false'*|*'"axUsable": false'*)
          echo ""
          echo "!!! ENVIRONMENT WENT UNAVAILABLE DURING '$suite' — the accessibility tree is"
          echo "    not being served, so every remaining suite would read every app as empty."
          echo "$H" | tr ',' '\n' | grep -i 'axUnusableReason\|screenLocked\|sessionOnConsole' | sed 's/^/    /'
          echo "    ABORTING. The failures above describe the environment, NOT the product."
          echo "    Unlock the screen and run again."
          exit 3
          ;;
      esac
      ;;
  esac
done
cleanup

report_skips() {
  [ "$skipped_total" -eq 0 ] && return
  echo ""
  echo "SKIPPED: $skipped_total 条断言这一跑没有执行 —$skipped_names"
  echo "  跳过不是绿 —— 这些断言什么都没验证。看 $LOGDIR/<suite>.log 里的 SKIP 行知道为什么。"
  echo "  上线前它们必须真的跑过一次。"
}

if [ "$failed" -gt 0 ]; then
  report_skips
  echo "
$failed suite(s) FAILED:$failed_names"
  echo "per-suite output kept in $LOGDIR"
  for s in $failed_names; do
    echo "--- $s ---"
    grep -E "^FAIL|^[0-9]+ failed|failure\(s\)" "$LOGDIR/$s.log" | head -10
  done
  exit 1
fi
if [ "$skipped_total" -gt 0 ]; then
  report_skips
  echo ""
  echo "all suites green —— 但上面那 $skipped_total 条没跑。日志留在 $LOGDIR"
  exit 0
fi
rm -rf "$LOGDIR"
echo "
all suites green"
