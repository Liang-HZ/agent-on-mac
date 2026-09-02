// 输入层：type / key / type_shell。
//
// 投递进**目标窗口的消息队列**（PostMessage WM_CHAR / WM_KEYDOWN），不碰全局输入
// 队列——用户的前台窗口永远看不见这些按键，这也是「agent 在后台干活」成立的根基。
// mac 侧用 CGEventPostToPid，同一件事的两种写法。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

static class Input
{
    [DllImport("user32.dll")] static extern IntPtr GetFocus();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
    [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] state);
    [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] state);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO info);

    [StructLayout(LayoutKind.Sequential)]
    struct GUITHREADINFO
    {
        public int cbSize; public uint flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public Win32.RECT rcCaret;
    }

    /// 一个**后台**线程此刻的键盘焦点。GetFocus 只答得出「和我共享输入状态的线程」，
    /// 所以应用不在前台时它一律返回 0；GetGUIThreadInfo 没有这个限制——这正是
    /// 「窗口在后台也能把字打进正确的控件」的关键，少了它 WM_CHAR 会投给顶层框架
    /// 窗口然后被无声丢掉（**看起来打了，其实什么也没发生**）。
    static IntPtr ThreadFocus(uint threadId)
    {
        if (threadId == 0) return IntPtr.Zero;
        var gi = new GUITHREADINFO();
        gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        if (!GetGUIThreadInfo(threadId, ref gi)) return IntPtr.Zero;
        return gi.hwndFocus;
    }
    [DllImport("user32.dll")] static extern short VkKeyScanW(char ch);
    [DllImport("user32.dll")] static extern short VkKeyScanExW(char ch, IntPtr hkl);
    [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint threadId);
    [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint mapType);
    [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr GetMessageExtraInfo();

    const uint WM_KEYDOWN = 0x0100, WM_KEYUP = 0x0101, WM_CHAR = 0x0102, WM_SYSKEYDOWN = 0x0104, WM_SYSKEYUP = 0x0105;

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }
    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public MOUSEINPUT mi; }
    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;

    // agent 自己注入的事件带这个标记，键盘钩子据此放行（拦的是用户，不是我们自己）。
    internal static readonly IntPtr AGENT_MARK = new IntPtr(0x4147454E); // "AGEN"

    // ---------------------------------------------------------------- 虚拟键表
    // mac 侧是硬编码 ANSI 键码表；Windows 用虚拟键码，同样的已知局限（非美式布局）。
    static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
    {
        {"return", 0x0D}, {"enter", 0x0D}, {"tab", 0x09}, {"space", 0x20},
        {"delete", 0x08}, {"backspace", 0x08}, {"forwarddelete", 0x2E}, {"del", 0x2E},
        {"escape", 0x1B}, {"esc", 0x1B},
        {"left", 0x25}, {"up", 0x26}, {"right", 0x27}, {"down", 0x28},
        {"home", 0x24}, {"end", 0x23}, {"pageup", 0x21}, {"pagedown", 0x22},
        {"insert", 0x2D}, {"capslock", 0x14},
        {"f1", 0x70}, {"f2", 0x71}, {"f3", 0x72}, {"f4", 0x73}, {"f5", 0x74}, {"f6", 0x75},
        {"f7", 0x76}, {"f8", 0x77}, {"f9", 0x78}, {"f10", 0x79}, {"f11", 0x7A}, {"f12", 0x7B},
    };

    const ushort VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12, VK_LWIN = 0x5B;

    /// 解析 "ctrl+shift+a" → 修饰键集 + 主键虚拟码。
    /// 键盘布局是**按线程**的：目标应用的输入语言可能和 helper 自己的不一样
    /// （Windows 允许每个应用记住自己的输入法/布局）。用调用线程的布局去算 VK，
    /// 在 AZERTY / Dvorak / 俄语键盘上就会敲出**另一个字符**——"ctrl+a" 变成 "ctrl+q"。
    /// 所以问**目标那个线程**的布局；问不到（hkl = Zero）才退回本线程。
    static IntPtr LayoutOf(Process proc)
    {
        try
        {
            IntPtr top;
            var tid = ThreadOf(proc, out top);
            if (tid != 0) return GetKeyboardLayout(tid);
        }
        catch { }
        return IntPtr.Zero;
    }

    static void ParseCombo(string combo, out List<ushort> mods, out ushort vk, out string mainName)
    {
        ParseCombo(combo, IntPtr.Zero, out mods, out vk, out mainName);
    }

    static void ParseCombo(string combo, IntPtr hkl, out List<ushort> mods, out ushort vk, out string mainName)
    {
        mods = new List<ushort>(); vk = 0; mainName = null;
        var parts = combo.Split('+').Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
        if (parts.Count == 0) throw new HelperError("empty key combo");
        for (int i = 0; i < parts.Count; i++)
        {
            var t = parts[i].ToLowerInvariant();
            bool isLast = i == parts.Count - 1;
            switch (t)
            {
                case "shift": mods.Add(VK_SHIFT); continue;
                case "ctrl": case "control": mods.Add(VK_CONTROL); continue;
                case "alt": case "option": case "opt": mods.Add(VK_MENU); continue;
                // mac 的 cmd 在 Windows 上对应 ctrl（cmd+c → ctrl+c）——这是跨平台
                // 脚本能直接复用的关键。要真正的 Win 键请写 "win"。
                case "cmd": case "command": case "meta": mods.Add(VK_CONTROL); continue;
                case "win": case "super": mods.Add(VK_LWIN); continue;
            }
            if (!isLast) throw new HelperError("unknown modifier \"" + parts[i] + "\" in \"" + combo + "\"");
            mainName = t;
            ushort found;
            if (Keys.TryGetValue(t, out found)) { vk = found; return; }
            if (t.Length == 1)
            {
                var sc = hkl != IntPtr.Zero ? VkKeyScanExW(t[0], hkl) : VkKeyScanW(t[0]);
                if (sc == -1) throw new HelperError("no key on this layout produces \"" + t + "\"");
                vk = (ushort)(sc & 0xFF);
                if ((sc & 0x100) != 0) mods.Add(VK_SHIFT);
                return;
            }
            throw new HelperError("unknown key \"" + parts[i] + "\" in \"" + combo + "\"");
        }
        throw new HelperError("key combo \"" + combo + "\" has modifiers but no key");
    }

    /// 目标窗口所属的线程 id（0 = 找不到）。
    static uint ThreadOf(Process proc, out IntPtr topWindow)
    {
        topWindow = IntPtr.Zero;
        var wins = Tree.RealWindows(proc.Id);
        if (wins.Count == 0) return 0;
        var fg = Win32.GetForegroundWindow();
        var top = wins.FirstOrDefault(w => w.HWnd == fg) ?? wins.FirstOrDefault(w => !w.Minimized && w.Visible) ?? wins[0];
        topWindow = top.HWnd;
        return GetWindowThreadProcessId(top.HWnd, IntPtr.Zero);
    }

    /// 字要打进哪个窗口。三级，依次可信：
    ///   1. 那个线程此刻的键盘焦点（GetGUIThreadInfo，**后台也问得出来**）
    ///   2. agent 自己 focus 过的那个控件
    ///   3. 顶层窗口——但这一级是**猜**，所以要说出来（见 FocusTargetOrThrow）
    static IntPtr FocusTarget(Process proc, out bool guessed)
    {
        guessed = false;
        var wins = Tree.RealWindows(proc.Id);
        if (wins.Count == 0) wins = Apps.WindowsOf(proc.Id, true);
        if (wins.Count == 0) throw new HelperError("no_windows: " + Helper.FriendlyName(proc) + " has no window to type into" + Tree.EnvSnapshot());
        var fg = Win32.GetForegroundWindow();
        var top = wins.FirstOrDefault(w => w.HWnd == fg) ?? wins.FirstOrDefault(w => !w.Minimized && w.Visible) ?? wins[0];

        foreach (var w in wins)
        {
            var f = ThreadFocus(GetWindowThreadProcessId(w.HWnd, IntPtr.Zero));
            if (f != IntPtr.Zero) return f;
        }
        var byAgent = Act.FocusedByAgent(proc.Id);
        if (byAgent != IntPtr.Zero) return byAgent;
        guessed = true;
        return top.HWnd;
    }

    /// 找不到真正的焦点时**报错，不假装**。往顶层框架窗口投 WM_CHAR 通常被无声丢掉：
    /// 返回 `typed: 12` 而一个字都没进去，是这套工具里最坏的一种失败——调用方据此
    /// 继续往下走，错得毫无痕迹。
    static IntPtr FocusTargetOrThrow(Process proc)
    {
        bool guessed;
        var h = FocusTarget(proc, out guessed);
        if (!guessed) return h;
        var editables = CountEditable(proc);
        throw new HelperError("no_focus: " + Helper.FriendlyName(proc) + " has nothing focused, so there is no field to type into" +
            " — text posted now would be dropped silently. Focus one first: desktop_query {filter:{roles:[\"TextField\",\"TextArea\"]}}" +
            " then desktop_do {ref, focus:true}." + (editables > 0 ? " (this window has " + editables + " editable field(s))" : ""));
    }

    static int CountEditable(Process proc)
    {
        try
        {
            var q = (Dictionary<string, object>)Tree.Query(new Dictionary<string, object> {
                { "pid", proc.Id }, { "filter", new Dictionary<string, object> { { "roles", new List<object> { "TextField", "TextArea" } } } } });
            var nodes = q.ContainsKey("nodes") ? q["nodes"] as List<object> : null;
            return nodes == null ? 0 : nodes.Count;
        }
        catch { return 0; }
    }

    // ---------------------------------------------------------------- type
    /// 和 Pointer.AssertCanPost 同一件事：目标以更高完整性级别运行时（管理员身份启动的
    /// 程序），UIPI 把消息静默丢掉——PostMessage 返回 false 而界面毫无反应。
    /// 回报 typed:12 却一个字都没进去，是这套工具里最坏的一种失败：调用方据此往下走，
    /// 错得毫无痕迹。用 WM_NULL 探一发，它走同一条 UIPI 判定且没有副作用。
    internal static void AssertCanPost(IntPtr h, Process proc)
    {
        if (Win32.PostMessageW(h, Win32.WM_NULL, IntPtr.Zero, IntPtr.Zero)) return;
        int err = Marshal.GetLastWin32Error();
        if (err == 5 /* ERROR_ACCESS_DENIED */)
            throw new HelperError("uipi_blocked: Windows refused to deliver keystrokes to " + Helper.FriendlyName(proc) +
                " — it runs at a higher integrity level than this helper (started \"as administrator\")." +
                " NOTHING was typed. Reading its UI still works; only input is blocked. Either run that app without" +
                " elevation, or start the agent's host process elevated too — this is a Windows security boundary.");
        throw new HelperError("post_failed: could not deliver keystrokes to " + Helper.FriendlyName(proc) +
            " (win32 error " + err + "); nothing was typed");
    }

    internal static object Type(Dictionary<string, object> p) { return TypeInner(p, false); }
    internal static object TypeShell(Dictionary<string, object> p)
    {
        var res = new Dictionary<string, object>();
        var text = Helper.StrOr(p, "text", null);
        var key = Helper.StrOr(p, "key", null);
        if (text == null && key == null) throw new HelperError("desktop_type_shell needs `text`, `key`, or both");
        if (text != null)
        {
            var r = (Dictionary<string, object>)TypeInner(p, true);
            foreach (var kv in r) res[kv.Key] = kv.Value;
        }
        if (key != null)
        {
            var kp = new Dictionary<string, object>(p); kp["key"] = key;
            var r = (Dictionary<string, object>)KeyInner(kp, true);
            foreach (var kv in r) res[kv.Key] = kv.Value;
        }
        return res;
    }

    static object TypeInner(Dictionary<string, object> p, bool shellTier)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        var text = Helper.StrOr(p, "text", null);
        if (text == null) throw new HelperError("type needs `text`");
        Guard.TextInput(proc, shellTier ? "type_shell" : "type");
        Custody.AssertAgentMayAct(proc.Id, "type");

        var hwnd = FocusTargetOrThrow(proc);
        AssertCanPost(hwnd, proc);   // 送不进去要现在就说，不能回报 typed:N 而一个字没进
        int chars = 0;
        // 按**字素簇**投递（emoji / 组合字符不能拆），与 mac 侧一致。
        var e = StringInfo.GetTextElementEnumerator(text);
        while (e.MoveNext())
        {
            var cluster = (string)e.Current;
            foreach (var ch in cluster)
                Win32.PostMessageW(hwnd, WM_CHAR, new IntPtr(ch), IntPtr.Zero);
            chars++;
            Thread.Sleep(4);
        }
        Custody.NoteAction(proc.Id, "输入");
        return new Dictionary<string, object> { { "typed", chars } };
    }

    // ---------------------------------------------------------------- key
    internal static object Key(Dictionary<string, object> p) { return KeyInner(p, false); }

    static object KeyInner(Dictionary<string, object> p, bool shellTier)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        var combo = Helper.StrOr(p, "key", null);
        if (combo == null) throw new HelperError("key needs `key`");
        Guard.TextInput(proc, shellTier ? "type_shell" : "key");
        Custody.AssertAgentMayAct(proc.Id, "key");

        List<ushort> mods; ushort vk; string mainName;
        ParseCombo(combo, LayoutOf(proc), out mods, out vk, out mainName);

        // 危险确认：ctrl+delete / shift+delete 这类不可逆删除
        var low = combo.ToLowerInvariant();
        bool isDelete = mainName == "delete" || mainName == "backspace" || mainName == "forwarddelete" || mainName == "del";
        if (isDelete && (low.Contains("ctrl") || low.Contains("cmd") || low.Contains("command") || low.Contains("shift")))
            Guard.Confirm("key", combo, proc.Id);

        // menu:true（缺省）——ctrl+<字母> 优先按下应用自己的菜单项，
        // 那是「派发应用的命令」而不是「把键送给焦点」。找不到菜单项就投按键。
        bool wantMenu = !(p.ContainsKey("menu") && p["menu"] is bool && !(bool)p["menu"]);
        if (wantMenu && mods.Count == 1 && mods[0] == VK_CONTROL && mainName != null && mainName.Length == 1)
        {
            var item = FindMenuItemFor(proc, mainName[0]);
            if (item != null)
            {
                object inv;
                if (item.Item1.TryGetCurrentPattern(InvokePattern.Pattern, out inv))
                {
                    Guard.ConfirmForElement(item.Item1, proc, "click");
                    ((InvokePattern)inv).Invoke();
                    Custody.NoteAction(proc.Id, "菜单");
                    return new Dictionary<string, object> {
                        { "pressed", combo }, { "method", "menu_item" }, { "menuItem", item.Item2 },
                        { "note", "dispatched the app's own menu command; pass menu:false to inject the keystroke itself" } };
                }
            }
        }

        // key 和 type 不同：Esc / F5 / 方向键这类按键交给顶层框架窗口本来就对，
        // 所以焦点问不出来时不硬报错，但**在结果里说明这一发是往框架窗口投的**，
        // 免得「按了没反应」查不出原因。
        bool guessed;
        var hwnd = FocusTarget(proc, out guessed);
        bool needActivate = Helper.Truthy(p, "activate");
        if (needActivate)
        {
            // 文档级快捷键（ctrl+s 等）有些应用只认真实键盘队列——显式 activate 才走这条，
            // 做完把前台还回去。
            var prevFg = Win32.GetForegroundWindow();
            var tops = Apps.WindowsOf(proc.Id, false);
            if (tops.Count > 0) Win32.SetForegroundWindow(tops[0].HWnd);
            Thread.Sleep(80);
            SendInputCombo(mods, vk);
            Thread.Sleep(60);
            if (prevFg != IntPtr.Zero) Win32.SetForegroundWindow(prevFg);
            Custody.NoteAction(proc.Id, "按键");
            return new Dictionary<string, object> { { "pressed", combo }, { "method", "hid_activated" }, { "activated", true } };
        }

        // ---- 带修饰键：必须让目标线程**真的看到修饰键是按下的** ----
        //
        // PostMessage 投一条 WM_KEYDOWN(VK_CONTROL) 并不会更新目标线程的键盘状态，
        // 于是它的消息循环里 TranslateMessage 看到的是「没按 Ctrl 的 a」——
        // 实测：ctrl+a 不但没全选，还往文档里插了一个字母 a。悄悄做错事比报错更糟。
        //
        // 解法：AttachThreadInput 把我们和目标线程的输入状态**接到一起**，
        // 在这段窗口里 SetKeyboardState 把修饰键设成按下，投键，等它处理完再还原。
        // 结果是 **ctrl+s / ctrl+a 这类文档级快捷键在后台就能生效**——
        // 不抢前台、不动光标（mac 上这类快捷键必须微激活抢 0.5 秒焦点，这里不用）。
        if (mods.Count > 0)
        {
            IntPtr topWin; uint theirs = ThreadOf(proc, out topWin);
            uint mine = GetCurrentThreadId();
            bool attached = theirs != 0 && AttachThreadInput(mine, theirs, true);
            if (!attached)
                throw new HelperError("cannot deliver \"" + combo + "\" into " + Helper.FriendlyName(proc) +
                    " without stealing focus: attaching to its input state was refused (elevated app, or it has no window)." +
                    " Retry with activate:true to use the real keyboard — that briefly takes the user's foreground.");
            var saved = new byte[256];
            try
            {
                var target = GetFocus();
                if (target == IntPtr.Zero) target = hwnd;   // 已由 FocusTarget 三级解析过
                GetKeyboardState(saved);
                var fake = (byte[])saved.Clone();
                foreach (var m in mods) fake[m] = 0x80;
                SetKeyboardState(fake);
                uint dn = mods.Contains(VK_MENU) ? WM_SYSKEYDOWN : WM_KEYDOWN;
                uint up = mods.Contains(VK_MENU) ? WM_SYSKEYUP : WM_KEYUP;
                Win32.PostMessageW(target, dn, new IntPtr(vk), Lparam(vk, false));
                Win32.PostMessageW(target, up, new IntPtr(vk), Lparam(vk, true));
                Thread.Sleep(80);   // 让它在状态还成立时把消息泵完
                SetKeyboardState(saved);
            }
            finally { AttachThreadInput(mine, theirs, false); }
            Custody.NoteAction(proc.Id, "按键");
            var rm = new Dictionary<string, object> { { "pressed", combo }, { "method", "event_record" }, { "activated", false } };
            if (guessed) rm["note"] = NoFocusNote;
            return rm;
        }

        // ---- 无修饰键：直接投消息队列即可 ----
        // 应用自己的消息循环会对 WM_KEYDOWN 调 TranslateMessage 生成 WM_CHAR，
        // 所以这里**不补** WM_CHAR——补了就是双份（一个 a 打成 aa）。
        Win32.PostMessageW(hwnd, WM_KEYDOWN, new IntPtr(vk), Lparam(vk, false));
        Win32.PostMessageW(hwnd, WM_KEYUP, new IntPtr(vk), Lparam(vk, true));
        Custody.NoteAction(proc.Id, "按键");
        var r2 = new Dictionary<string, object> { { "pressed", combo } };
        if (guessed) r2["note"] = NoFocusNote;
        return r2;
    }

    const string NoFocusNote =
        "nothing in this app has keyboard focus, so the key went to its top-level window." +
        " Frame-level keys (escape, F-keys, arrows) usually still act; a character key most likely did nothing." +
        " Focus a control first (desktop_do {ref, focus:true}) if it had no effect.";

    static IntPtr Lparam(ushort vk, bool up)
    {
        uint scan = MapVirtualKeyW(vk, 0);
        uint l = 1u | (scan << 16);
        if (up) l |= 0xC0000000;
        return new IntPtr((int)l);
    }

    static void SendInputCombo(List<ushort> mods, ushort vk)
    {
        var seq = new List<INPUT>();
        foreach (var m in mods) seq.Add(KeyEvent(m, false));
        seq.Add(KeyEvent(vk, false));
        seq.Add(KeyEvent(vk, true));
        for (int i = mods.Count - 1; i >= 0; i--) seq.Add(KeyEvent(mods[i], true));
        var arr = seq.ToArray();
        SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
    }

    static INPUT KeyEvent(ushort vk, bool up)
    {
        return new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = up ? KEYEVENTF_KEYUP : 0, time = 0, dwExtraInfo = AGENT_MARK } },
        };
    }

    /// 找带有这个访问键的菜单项（"Ctrl+S" 之类的加速键文本）。
    static Tuple<AutomationElement, string> FindMenuItemFor(Process proc, char letter)
    {
        try
        {
            var menu = (Dictionary<string, object>)Tree.Menu(new Dictionary<string, object> { { "pid", proc.Id } });
            var items = menu.ContainsKey("items") ? menu["items"] as List<object> : null;
            if (items == null) return null;
            foreach (Dictionary<string, object> it in items)
            {
                object sc; if (!it.TryGetValue("shortcut", out sc)) continue;
                var s = Convert.ToString(sc).ToLowerInvariant();
                if (s.Contains("ctrl") && s.EndsWith("+" + char.ToLowerInvariant(letter)))
                {
                    int rpid; var el = Refs.Get((string)it["ref"], out rpid);
                    return Tuple.Create(el, (string)it["path"]);
                }
            }
        }
        catch { }
        return null;
    }
}
