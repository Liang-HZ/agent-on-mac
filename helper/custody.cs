// 治理：托管（hold）/ 交还（release）/ 状态 / 任务名 / 身份。
//
// 托管是**围栏，不是牢笼**：
//   · 走马灯遮罩浮在被驱动的窗口上，用户一眼看得见 agent 正在开这个应用
//   · 用户对这个窗口的点击被遮罩实体挡住、键盘输入被低级钩子吞掉，
//     而 agent 自己照常操作（两者走的根本不是同一条通道：agent 走 PostMessage，
//     用户走真实输入队列——钩子按 LLKHF_INJECTED 区分）
//   · Esc、Alt+Tab、Ctrl+Alt+Del、Win 键永远放行
//   · **helper 一死，遮罩和钩子一起消失**：拦人输入是「还活着的进程」才有的权力
//   · 看不见「接管」按钮就不拦键盘：窗口关了/最小化了，拦截自动停手
//
// 接管**不是 agent 能自己解除的**：unlock 和重新 lock 都被拒绝；
// 回来的路只有 hold {reclaim:true}，且只在用户亲口让它继续时才用。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Custody
{
    class Held
    {
        public int Pid;
        public string Name;
        public string Mode = "agent";      // agent | user（用户已接管）
        public bool Keyboard = true;
        public string Doing;
        public DateTime LastAction = DateTime.UtcNow;
        public int UserBlocked;
        public DateTime LastHint = DateTime.MinValue;
        public Overlay Ov;
        public string ClaimFile;
    }

    static readonly object Mu = new object();
    static readonly Dictionary<int, Held> Holds = new Dictionary<int, Held>();
    static readonly Dictionary<int, string> OpenedByAgent = new Dictionary<int, string>();

    internal static string Agent = "unknown agent", AgentVersion = "", Surface = "", Workspace = "",
                           ConversationTitle = "", SessionId = "", Label = "", StartedAt = "";

    static string AgentsDir() { return Path.Combine(Guard.StateDir(), "agents"); }

    // ---------------------------------------------------------------- 互斥
    //
    // 一个应用同时只有一个 agent 托管。互斥用**文件的原子独占创建**，不是查一眼
    // 共享状态——后者慢一个心跳，会让两边都拿到托管、一个窗口叠四层遮罩。
    static string ClaimApp(int pid)
    {
        Directory.CreateDirectory(AgentsDir());
        var f = Path.Combine(AgentsDir(), "app-" + pid + ".claim");
        try
        {
            using (var fs = new FileStream(f, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var w = new StreamWriter(fs, new UTF8Encoding(false)))
            {
                w.Write(SessionId + "\n" + Process.GetCurrentProcess().Id + "\n" +
                        (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalSeconds);
            }
            return f;
        }
        catch (IOException)
        {
            // 已被占：owner 还活着吗？死了/超过 12 小时就是陈旧，回收后再抢一次
            try
            {
                var lines = File.ReadAllLines(f);
                int ownerPid; long at;
                bool dead = lines.Length < 3 || !int.TryParse(lines[1], out ownerPid) || !ProcAlive(ownerPid);
                bool old = lines.Length >= 3 && long.TryParse(lines[2], out at) &&
                           (DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalSeconds - at > 12 * 3600;
                if (dead || old) { File.Delete(f); return ClaimApp(pid); }
                var who = lines.Length > 0 ? lines[0] : "another agent";
                var peer = ReadPeer(who);
                throw new HelperError("custody_conflict: another agent is already holding this app" +
                    (peer != null ? " — " + peer : " (session " + who + ")") +
                    "; you can read it, but not drive it. Ask the user, or work on a different app.");
            }
            catch (HelperError) { throw; }
            catch { throw new HelperError("custody_conflict: another agent is already holding this app"); }
        }
    }

    static bool ProcAlive(int pid) { try { Process.GetProcessById(pid); return true; } catch { return false; } }

    static string ReadPeer(string session)
    {
        try
        {
            var f = Path.Combine(AgentsDir(), session + ".json");
            if (!File.Exists(f)) return null;
            var d = Helper.Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(f, Encoding.UTF8));
            return Helper.StrOr(d, "agent", "another agent") + " · " + Helper.StrOr(d, "conversationTitle", "(untitled)");
        }
        catch { return null; }
    }

    static void ReleaseClaim(Held h)
    {
        try { if (h.ClaimFile != null && File.Exists(h.ClaimFile)) File.Delete(h.ClaimFile); } catch { }
    }

    // ---------------------------------------------------------------- 闸门
    //
    // 「用户接管期间，agent 的一切改动一律拒绝」这条挂在**目标解析之后**的统一入口，
    // 加新命令绕不过去。
    internal static void AssertAgentMayAct(int pid, string what)
    {
        lock (Mu)
        {
            Held h;
            if (!Holds.TryGetValue(pid, out h)) return;
            if (h.Mode == "user")
                throw new HelperError("takeover_by_user: the user pressed 接管 on " + h.Name + " and is driving it themselves;" +
                    " " + what + " was not performed. Say you are waiting — only they can hand it back," +
                    " and only then may you call desktop_session {op:\"hold\", reclaim:true}.");
        }
    }

    internal static void NoteAction(int pid, string doing)
    {
        lock (Mu)
        {
            Held h;
            if (Holds.TryGetValue(pid, out h)) { h.Doing = doing; h.LastAction = DateTime.UtcNow; if (h.Ov != null) h.Ov.SetDoing(doing); }
        }
        Publish();
    }

    // ---------------------------------------------------------------- lock
    internal static object Lock(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        bool keyboard = !(p.ContainsKey("keyboard") && p["keyboard"] is bool && !(bool)p["keyboard"]);
        bool reclaim = Helper.Truthy(p, "reclaim");

        lock (Mu)
        {
            Held existing;
            if (Holds.TryGetValue(proc.Id, out existing))
            {
                if (existing.Mode == "user" && !reclaim)
                    throw new HelperError("takeover_by_user: the user paused you on " + existing.Name + "." +
                        " Re-holding would silently cancel a pause they deliberately asked for, so it is refused." +
                        " Only after they tell you in chat to carry on, call hold {reclaim:true}.");
                if (existing.Mode == "user" && reclaim)
                {
                    existing.Mode = "agent";
                    if (existing.Ov != null) existing.Ov.SetMode("agent");
                    Publish();
                    return Report(existing, null);
                }
                existing.Keyboard = keyboard;
                Publish();
                return Report(existing, null);
            }
        }

        var claim = ClaimApp(proc.Id);
        var held = new Held { Pid = proc.Id, Name = Helper.FriendlyName(proc), Keyboard = keyboard, ClaimFile = claim };
        string overlayHidden = null;
        try { held.Ov = Overlay.Show(proc.Id, held.Name, delegate { ToggleMode(proc.Id); }); }
        catch (Exception e) { overlayHidden = "overlay could not be drawn: " + e.Message; }

        lock (Mu) Holds[proc.Id] = held;
        string kbFail = null;
        if (keyboard) { try { KeyBlock.Enable(); } catch (Exception e) { kbFail = e.Message; } }
        Publish();
        var res = (Dictionary<string, object>)Report(held, kbFail);
        if (overlayHidden != null) res["overlayHidden"] = overlayHidden;
        return res;
    }

    static object Report(Held h, string kbFail)
    {
        var d = new Dictionary<string, object>
        {
            { "locked", new Dictionary<string, object> { { "pid", h.Pid }, { "name", h.Name } } },
            { "mode", h.Mode },
            { "keyboard", h.Keyboard && KeyBlock.Active },
        };
        if (kbFail != null) d["keyboardBlockFailed"] = kbFail;
        return d;
    }

    /// 用户按下遮罩上的「接管 / 交还」按钮。
    static void ToggleMode(int pid)
    {
        lock (Mu)
        {
            Held h;
            if (!Holds.TryGetValue(pid, out h)) return;
            h.Mode = h.Mode == "agent" ? "user" : "agent";
            if (h.Ov != null) h.Ov.SetMode(h.Mode);
        }
        Publish();
    }

    /// 用户在被托管的窗口上点/敲被挡住了——**要告诉他**，不然「被托管」看起来就像
    /// 「这台机器坏了」。两秒内只说一次。
    internal static void NoteUserBlocked(int pid)
    {
        lock (Mu)
        {
            Held h;
            if (!Holds.TryGetValue(pid, out h)) return;
            h.UserBlocked++;
            if ((DateTime.UtcNow - h.LastHint).TotalSeconds >= 2)
            {
                h.LastHint = DateTime.UtcNow;
                if (h.Ov != null) h.Ov.FlashHint();
            }
        }
    }

    // ---------------------------------------------------------------- unlock
    internal static object Unlock(Dictionary<string, object> p)
    {
        Held target = null;
        lock (Mu)
        {
            if (!p.ContainsKey("app") && !p.ContainsKey("pid"))
            {
                if (Holds.Count == 0) throw new HelperError("nothing is locked");
                if (Holds.Count > 1)
                    throw new HelperError(Holds.Count + " apps are locked (" +
                        string.Join(", ", Holds.Values.Select(h => h.Name)) + "); name the one to release");
                target = Holds.Values.First();
            }
        }
        if (target == null)
        {
            string how; var proc = Apps.Resolve(p, out how);
            lock (Mu) Holds.TryGetValue(proc.Id, out target);
            if (target == null)
                return new Dictionary<string, object> {
                    { "unlocked", Helper.AppInfo(proc, false) }, { "wasLocked", false } };
        }
        if (target.Mode == "user")
            throw new HelperError("takeover_by_user: the user is driving " + target.Name + "; only they can end that." +
                " Releasing here would cancel their pause, so it is refused.");

        lock (Mu) Holds.Remove(target.Pid);
        if (target.Ov != null) target.Ov.Close();
        ReleaseClaim(target);
        lock (Mu) { if (!Holds.Values.Any(h => h.Keyboard)) KeyBlock.Disable(); }
        Publish();
        return new Dictionary<string, object> {
            { "unlocked", new Dictionary<string, object> { { "pid", target.Pid }, { "name", target.Name } } },
            { "wasLocked", true } };
    }

    // ---------------------------------------------------------------- status
    internal static object Status(Dictionary<string, object> p)
    {
        var locks = new List<object>();
        lock (Mu)
        {
            foreach (var h in Holds.Values)
            {
                var d = new Dictionary<string, object>
                {
                    { "pid", h.Pid }, { "name", h.Name }, { "mode", h.Mode },
                    { "keyboard", h.Keyboard && KeyBlock.Active },
                    { "frontmost", Helper.IsFrontmost(h.Pid) },
                    { "openedByAgent", OpenedByAgent.ContainsKey(h.Pid) },
                };
                if (h.Doing != null) { d["doing"] = h.Doing; d["secondsAgo"] = (int)(DateTime.UtcNow - h.LastAction).TotalSeconds; }
                if (h.UserBlocked > 0)
                {
                    d["userBlocked"] = h.UserBlocked;
                    d["userBlockedNote"] = "有人在敲你正开着的窗口，他多半是想自己来——问一句要不要交还，别继续埋头干";
                }
                locks.Add(d);
            }
        }
        return new Dictionary<string, object>
        {
            { "locks", locks },
            { "openedByAgent", OpenedByAgent.Select(kv => (object)new Dictionary<string, object> { { "pid", kv.Key }, { "name", kv.Value } }).ToList() },
            { "me", new Dictionary<string, object> {
                { "agent", Agent }, { "session", SessionId }, { "conversation", ConversationTitle },
                { "label", Label }, { "origin", Surface }, { "workspace", Workspace },
                { "conversationTitle", ConversationTitle } } },
            { "otherAgents", OtherAgents() },
        };
    }

    static List<object> OtherAgents()
    {
        var res = new List<object>();
        try
        {
            if (!Directory.Exists(AgentsDir())) return res;
            foreach (var f in Directory.GetFiles(AgentsDir(), "*.json"))
            {
                try
                {
                    var d = Helper.Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(f, Encoding.UTF8));
                    if (Helper.StrOr(d, "session", "") == SessionId) continue;
                    int pid = Helper.IntOr(d, "pid", 0);
                    if (pid != 0 && !ProcAlive(pid)) { try { File.Delete(f); } catch { } continue; }
                    res.Add(new Dictionary<string, object> {
                        { "agent", Helper.StrOr(d, "agent", "?") }, { "origin", Helper.StrOr(d, "surface", "") },
                        { "conversation", Helper.StrOr(d, "conversationTitle", "") },
                        { "session", Helper.StrOr(d, "session", "") },
                        { "apps", d.ContainsKey("entries") ? d["entries"] : new List<object>() } });
                }
                catch { }
            }
        }
        catch { }
        return res;
    }

    // ---------------------------------------------------------------- label / identify
    internal static object SetLabel(Dictionary<string, object> p)
    {
        var l = Helper.StrOr(p, "label", null);
        if (l == null) throw new HelperError("set_label needs `label`");
        Label = l.Length > 60 ? l.Substring(0, 60) : l;
        Publish();
        return new Dictionary<string, object> { { "label", Label }, { "conversation", ConversationTitle } };
    }

    internal static object Identify(Dictionary<string, object> p)
    {
        Agent = Helper.StrOr(p, "agent", Agent);
        AgentVersion = Helper.StrOr(p, "agentVersion", AgentVersion);
        Surface = Helper.StrOr(p, "surface", Surface);
        Workspace = Helper.StrOr(p, "workspace", Workspace);
        ConversationTitle = Helper.StrOr(p, "conversationTitle", ConversationTitle);
        SessionId = Helper.StrOr(p, "session", SessionId);
        StartedAt = Helper.StrOr(p, "startedAt", StartedAt);
        Publish();
        return new Dictionary<string, object> { { "agent", Agent }, { "session", SessionId }, { "restored", 0 },
            { "restoreReport", new List<object>() } };
    }

    // ---------------------------------------------------------------- 共享状态
    //
    // 落盘让「人看到的」和「agent 看到的」是同一份数据，也让本机所有 agent 互相看得见。
    // 目录/文件只有本用户能读（Windows 靠用户 profile 的 ACL；不额外靠父目录兜底）。
    static readonly object PubLock = new object();
    internal static void Publish()
    {
        if (string.IsNullOrEmpty(SessionId)) return;
        lock (PubLock)
        {
            try
            {
                Directory.CreateDirectory(AgentsDir());
                var entries = new List<object>();
                lock (Mu)
                {
                    foreach (var h in Holds.Values)
                    {
                        var e = new Dictionary<string, object> {
                            { "pid", h.Pid }, { "name", h.Name }, { "state", h.Mode }, { "keyboard", h.Keyboard } };
                        if (h.Doing != null) { e["doing"] = h.Doing; e["secondsAgo"] = (int)(DateTime.UtcNow - h.LastAction).TotalSeconds; }
                        entries.Add(e);
                    }
                    foreach (var kv in OpenedByAgent)
                        if (!Holds.ContainsKey(kv.Key))
                            entries.Add(new Dictionary<string, object> { { "pid", kv.Key }, { "name", kv.Value }, { "state", "opened" } });
                }
                var doc = new Dictionary<string, object>
                {
                    { "pid", Process.GetCurrentProcess().Id }, { "agent", Agent }, { "agentVersion", AgentVersion },
                    { "surface", Surface }, { "workspace", Workspace }, { "conversationTitle", ConversationTitle },
                    { "session", SessionId }, { "label", Label }, { "conversation", ConversationTitle },
                    { "origin", Surface }, { "startedAt", StartedAt }, { "entries", entries },
                };
                var path = Path.Combine(AgentsDir(), SessionId + ".json");
                var tmp = path + ".tmp";
                File.WriteAllText(tmp, Helper.Json.Serialize(doc), new UTF8Encoding(false));
                if (File.Exists(path)) File.Delete(path);
                File.Move(tmp, path);
            }
            catch { } // 记账失败绝不让真正的操作失败
        }
    }

    /// 进程退出时把自己的痕迹清掉（遮罩、钩子、认领、状态文件）。
    internal static void Retire()
    {
        try
        {
            List<Held> all;
            lock (Mu) { all = Holds.Values.ToList(); Holds.Clear(); }
            foreach (var h in all) { if (h.Ov != null) h.Ov.Close(); ReleaseClaim(h); }
            KeyBlock.Disable();
            if (!string.IsNullOrEmpty(SessionId))
            {
                var f = Path.Combine(AgentsDir(), SessionId + ".json");
                if (File.Exists(f)) File.Delete(f);
            }
        }
        catch { }
    }

    /// 被托管的应用当前是否处于「用户接管」态——键盘钩子据此决定拦不拦。
    internal static bool ShouldBlockKeysFor(int pid)
    {
        lock (Mu)
        {
            Held h;
            if (!Holds.TryGetValue(pid, out h)) return false;
            if (h.Mode == "user") return false;          // 用户接管了，键盘当然还给他
            if (!h.Keyboard) return false;
            if (h.Ov == null || !h.Ov.ButtonVisible) return false;  // 看不见出口就不锁门
            return true;
        }
    }
}
