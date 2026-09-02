// 物理通道：click / click_at / scroll / drag。
//
// 两条路，结果里的 method 永远写明走了哪条：
//   event_record   PostMessage 投进目标窗口自己的消息队列——不抢焦点、不动光标、
//                  窗口甚至不需要可见。这是 Windows 天然具备的能力（mac 上要靠
//                  SkyLight 私有事件记录才做得到同一件事）。
//   hid_activated  SendInput 走全局输入流的回落：要求窗口可见、短暂抬到前台、
//                  可能被用户的鼠标打断（interference_aborted）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

static class Pointer
{
    [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public MOUSEINPUT mi; public int pad1, pad2; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    const uint INPUT_MOUSE = 0;
    const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004,
               MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010, MOUSEEVENTF_WHEEL = 0x0800,
               MOUSEEVENTF_HWHEEL = 0x1000, MOUSEEVENTF_ABSOLUTE = 0x8000;

    const uint WM_MOUSEMOVE = 0x0200, WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202, WM_LBUTTONDBLCLK = 0x0203,
               WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205, WM_MOUSEWHEEL = 0x020A, WM_MOUSEHWHEEL = 0x020E;
    const int MK_LBUTTON = 0x0001, MK_RBUTTON = 0x0002;

    // ---------------------------------------------------------------- 坐标
    /// 元素能被点的那个点：用**可见矩形**的中心，不是 frame 的中心——
    /// 滚动列表报的是整段内容的 frame，中心可能在屏幕外。
    static Win32.POINT PointFor(AutomationElement el)
    {
        // 应用自己给的可点击点最准（UIA ClickablePoint）
        try
        {
            var cp = el.GetClickablePoint();
            return new Win32.POINT { X = (int)Math.Round(cp.X), Y = (int)Math.Round(cp.Y) };
        }
        catch { }
        var r = Tree.Bounds(el);
        var vis = Tree.VisibleRect(r);
        if (!vis.HasValue)
            throw new HelperError("offscreen: this element is not on any screen (frame " +
                (r.IsEmpty ? "unknown" : r.ToString()) + "); scroll it into view first (desktop_do {ref, action:\"ScrollToVisible\"})");
        var v = vis.Value;
        return new Win32.POINT { X = (int)Math.Round(v.X + v.Width / 2), Y = (int)Math.Round(v.Y + v.Height / 2) };
    }

    /// 这个像素上此刻真正落着哪个顶层窗口（Z 序意义上的）——投递就投给它。
    static IntPtr WindowAt(Win32.POINT pt, int wantPid, out bool covered)
    {
        covered = false;
        var h = Win32.WindowFromPoint(pt);
        if (h == IntPtr.Zero) return IntPtr.Zero;
        int hpid; Win32.GetWindowThreadProcessId(h, out hpid);
        if (wantPid > 0 && hpid != wantPid) { covered = true; }
        return h;
    }

    static Win32.POINT ToClient(IntPtr hwnd, Win32.POINT screen)
    {
        var p = screen;
        Win32.ScreenToClient(hwnd, ref p);
        return p;
    }

    [DllImport("user32.dll")] static extern IntPtr RealChildWindowFromPoint(IntPtr parent, Win32.POINT clientPt);

    /// 投得进去吗？**先探一发再动手**，不要投完了假装成功。
    ///
    /// 目标以更高完整性级别运行时（用「以管理员身份运行」起的程序、任务管理器、
    /// 注册表编辑器…），UIPI 会把我们的消息**静默丢掉**：PostMessage 返回 false、
    /// GetLastError 是 ERROR_ACCESS_DENIED，而界面上什么都不会发生。不查返回值的话，
    /// click_at 会回报 method:"event_record" 成功而那一下根本没送到——
    /// 「悄悄降级」正是这套工具最不该出的错。
    ///
    /// 探针用 WM_NULL：它是标准的空消息，走的是**同一条** UIPI 判定，
    /// 但对目标没有任何副作用。这和 mac 侧「往离屏窗口投一发点击来实测
    /// backgroundPointer 可用性」是同一个套路——实测，不假定。
    static void AssertCanPost(IntPtr h, Process proc)
    {
        if (Win32.PostMessageW(h, Win32.WM_NULL, IntPtr.Zero, IntPtr.Zero)) return;
        int err = Marshal.GetLastWin32Error();
        if (err == 5 /* ERROR_ACCESS_DENIED */)
            throw new HelperError("uipi_blocked: Windows refused to deliver input to " + Helper.FriendlyName(proc) +
                " — it runs at a higher integrity level than this helper (it was started \"as administrator\")." +
                " NOTHING was delivered. Reading its UI still works; only input is blocked. Either run that app without" +
                " elevation, or start the agent's host process elevated too — this is a Windows security boundary," +
                " not something this tool can work around.");
        throw new HelperError("post_failed: could not deliver input to " + Helper.FriendlyName(proc) +
            " (win32 error " + err + "); nothing was delivered");
    }

    /// 钻到那个点上**最深的子窗口**。
    ///
    /// 这是 mac 和 Windows 分道扬镳的地方：mac 把事件投给窗口，AppKit 自己会把它
    /// 派送到该收的那个 view；Windows 的 PostMessage **不做任何派送**——消息投给谁
    /// 就是谁收。而 Win32 里每个控件都是**独立的子窗口**，所以把 WM_LBUTTONDOWN
    /// 投给顶层窗体，等于在窗体的客户区上点了一下，那颗按钮根本不知道。
    /// 实测就是这样翻的车：click_at 回报 event_record 成功，fixture 一个点击都没收到。
    /// 用 RealChildWindowFromPoint（比 ChildWindowFromPointEx 更懂禁用/透明控件）
    /// 逐层下钻，投给真正落在那个像素上的控件。
    static IntPtr DeepestChildAt(IntPtr top, Win32.POINT screen)
    {
        var cur = top;
        for (int depth = 0; depth < 24; depth++)
        {
            var p = screen;
            Win32.ScreenToClient(cur, ref p);
            IntPtr child;
            try { child = RealChildWindowFromPoint(cur, p); }
            catch { break; }
            if (child == IntPtr.Zero || child == cur) break;
            cur = child;
        }
        return cur;
    }

    static IntPtr MakeLParam(int x, int y) { return new IntPtr((y << 16) | (x & 0xFFFF)); }

    // ---------------------------------------------------------------- 干扰检测
    //
    // 用户的鼠标动了就**中止**，不是「检测到了但继续干」。
    static Win32.POINT CursorNow() { Win32.POINT p; Win32.GetCursorPos(out p); return p; }
    static void AssertNoInterference(Win32.POINT before, string what)
    {
        var now = CursorNow();
        if (Math.Abs(now.X - before.X) > 3 || Math.Abs(now.Y - before.Y) > 3)
            throw new HelperError("interference_aborted: the pointer moved while " + what +
                " — someone is using this machine, so the operation was abandoned rather than fought over");
    }

    // ---------------------------------------------------------------- click
    /// 语义点击：先试 AX 各层，走不通才落到物理通道。
    internal static object SemanticClick(Dictionary<string, object> p)
    {
        int pid; Process proc;
        var el = Act.Target(p, out pid, out proc);
        Custody.AssertAgentMayAct(pid, "click");
        bool mouseOnly = Helper.Truthy(p, "mouse");
        var button = Helper.StrOr(p, "button", "left");
        if (button == "right") mouseOnly = true;

        if (!mouseOnly)
        {
            var fg0 = Act.FgBefore();
            var action = Helper.StrOr(p, "action", null);
            if (action != null)
            {
                Guard.ConfirmForElement(el, proc, "click");
                Act.Do(new Dictionary<string, object> { { "ref", Refs.Add(el, pid) }, { "action", action } });
                var r = new Dictionary<string, object> { { "method", "ax_action" }, { "action", "AX" + Tree.StripAX(action) } };
                Act.NoteFg(r, fg0, proc);
                return r;
            }
            // 行 → 选中；文本框 → 聚焦；其余 → Press
            object o;
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o) && Tree.Role(el) == "Row")
            {
                Guard.ConfirmForElement(el, proc, "click");
                ((SelectionItemPattern)o).Select();
                Custody.NoteAction(pid, "点击");
                var r = new Dictionary<string, object> { { "method", "ax_select_row" } };
                Act.NoteFg(r, fg0, proc);
                return r;
            }
            var role = Tree.Role(el);
            if (role == "TextField" || role == "TextArea" || role == "ComboBox")
            {
                try
                {
                    bool stole = Act.Focus(el, proc);
                    Custody.NoteAction(pid, "点击");
                    var r = new Dictionary<string, object> { { "method", "ax_focus" } };
                    if (stole) r["activated"] = true;
                    return r;
                }
                catch { }
            }
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out o))
            {
                Guard.ConfirmForElement(el, proc, "click");
                ((InvokePattern)o).Invoke();
                Custody.NoteAction(pid, "点击");
                var r = new Dictionary<string, object> { { "method", "ax_action" }, { "action", "AXPress" } };
                Act.NoteFg(r, fg0, proc);
                return r;
            }
        }

        // 物理通道
        Guard.ConfirmForElement(el, proc, "click");
        var pt = PointFor(el);
        return PhysicalClick(pt, pid, Helper.IntOr(p, "clicks", 1), button, proc);
    }

    internal static object ClickAt(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        Custody.AssertAgentMayAct(proc.Id, "click");
        if (!p.ContainsKey("x") || !p.ContainsKey("y")) throw new HelperError("click_at needs `x` and `y`");
        var pt = new Win32.POINT { X = (int)Helper.DblOr(p, "x", 0), Y = (int)Helper.DblOr(p, "y", 0) };
        // 按坐标点也要过危险闸：先对那个像素做命中测试，读出真正落在那里的控件标签。
        Guard.ConfirmForPoint(pt, proc);
        return PhysicalClick(pt, proc.Id, Helper.IntOr(p, "clicks", 1), Helper.StrOr(p, "button", "left"), proc);
    }

    static object PhysicalClick(Win32.POINT pt, int pid, int clicks, string button, Process proc)
    {
        clicks = Math.Min(Math.Max(clicks, 1), 3);
        bool covered;
        var hwnd = WindowAt(pt, pid, out covered);

        // 首选：投进目标窗口自己的队列。窗口不必可见、不必在前台。
        var target = TargetWindowOfPid(pt, pid);
        if (target != IntPtr.Zero)
        {
            target = DeepestChildAt(target, pt);   // 投给真正落在那个像素上的控件，不是它的窗体
            AssertCanPost(target, proc);           // 送不进去就说，别回报一次没发生的点击
            // **点被别的窗口盖住时，投进去的鼠标消息不算数**——这是 Windows 与 mac 的分野。
            //
            // mac 的事件记录投给窗口就成立，窗口可不可见都行。Windows 这边实测：
            // 同一个窗口句柄、同一条 WM_LBUTTONDOWN/UP，窗口露着时按钮响应，被盖住时
            // **一声不响地丢掉**（不是 UIPI，PostMessage 返回真）。原因是控件自己会拿
            // 那个像素去做命中校验（WindowFromPoint 之类），盖住时命中的是压在上面那位，
            // 于是它认定这一下不属于自己。
            // 排查记录：一度以为是「窗口不活跃」，实测否掉了——出问题时 fixture 明明是
            // 前台、主窗口也是 focused；把光标停到按钮正上方也照样不落。真正的变量是
            // activate 顺带做的**抬到 Z 序最上**。
            //
            // 所以盖住就**拒绝**，不硬投——这正是文档里写明的那条：
            // 「a point behind another window is refused, not clicked blind」。
            // 回报一次没发生的点击，比一个明确的错误糟糕得多。
            // 元素寻址那条路（desktop_do / UIA Invoke）不受遮挡影响，是这里该指的出路。
            // 键盘也不受影响：WM_CHAR 投进被盖住的窗口照样进得去（已实测）。
            if (covered)
                throw new HelperError("covered: the point (" + pt.X + "," + pt.Y + ") is behind another window, and a" +
                    " posted mouse click there is silently discarded by the app — nothing was clicked. Address the element" +
                    " instead (desktop_do {ref|selector}), which works regardless of what is on top; or bring the window" +
                    " forward first (desktop_app {op:\"activate\"}) if you accept taking the user's focus.");
            {
            var c = ToClient(target, pt);
            var lp = MakeLParam(c.X, c.Y);
            bool right = button == "right";
            for (int i = 0; i < clicks; i++)
            {
                Win32.PostMessageW(target, WM_MOUSEMOVE, IntPtr.Zero, lp);
                if (right)
                {
                    Win32.PostMessageW(target, WM_RBUTTONDOWN, new IntPtr(MK_RBUTTON), lp);
                    Win32.PostMessageW(target, WM_RBUTTONUP, IntPtr.Zero, lp);
                }
                else
                {
                    Win32.PostMessageW(target, i == 1 ? WM_LBUTTONDBLCLK : WM_LBUTTONDOWN, new IntPtr(MK_LBUTTON), lp);
                    Win32.PostMessageW(target, WM_LBUTTONUP, IntPtr.Zero, lp);
                }
                Thread.Sleep(20);
            }
            Custody.NoteAction(pid, "点击");
            return new Dictionary<string, object> {
                { "clicked", new List<object> { pt.X, pt.Y } }, { "clicks", clicks },
                { "method", "event_record" }, { "activated", false }, { "window", target.ToInt64() },
                { "note", "delivered into the app's own message queue: no focus taken, no cursor moved" } };
            }
        }

        // 回落：真实鼠标。要求那个点确实露着，且用户没在用鼠标。
        if (covered)
            throw new HelperError("the point (" + pt.X + "," + pt.Y + ") is behind another app's window; " +
                "refusing to click blind — bring the window forward (desktop_app {op:\"activate\"}) or click a visible point");
        var before = CursorNow();
        var prevFg = Win32.GetForegroundWindow();
        var wins = Apps.WindowsOf(pid, false);
        if (wins.Count > 0) Win32.SetForegroundWindow(wins[0].HWnd);
        Thread.Sleep(60);
        AssertNoInterference(before, "clicking");
        Win32.SetCursorPos(pt.X, pt.Y);
        for (int i = 0; i < clicks; i++)
        {
            MouseEvent(button == "right" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN, 0);
            MouseEvent(button == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP, 0);
            Thread.Sleep(30);
        }
        Win32.SetCursorPos(before.X, before.Y);
        if (prevFg != IntPtr.Zero) Win32.SetForegroundWindow(prevFg);
        Custody.NoteAction(pid, "点击");
        return new Dictionary<string, object> {
            { "clicked", new List<object> { pt.X, pt.Y } }, { "clicks", clicks },
            { "method", "hid_activated" }, { "activated", true }, { "interference", null } };
    }

    /// 这个点上属于目标进程的顶层窗口（投递按窗口寻址）。
    static IntPtr TargetWindowOfPid(Win32.POINT pt, int pid)
    {
        var h = Win32.WindowFromPoint(pt);
        if (h != IntPtr.Zero)
        {
            int hpid; Win32.GetWindowThreadProcessId(h, out hpid);
            if (hpid == pid) return h;
            // UWP：命中的是寄宿框架窗口，但界面归应用进程——投给命中的那个句柄仍然对
            var owner = Apps.TopWindows(true).FirstOrDefault(w => w.HWnd == h);
            if (owner != null && (owner.Pid == pid || owner.HostPid == pid)) return h;
        }
        // 被别人盖住 / 不可见：按几何找目标进程自己的窗口，照样能投。
        // **最小化的窗口要排除**：GetWindowRect 对 IsIconic 窗口返回的是
        // (-32000,-32000) 这个哨兵值，不是位置。不排除的话，往一个最小化窗口的
        // 「坐标」投点击会命中并回报成功——对着一个谁也看不见的窗口点了一下。
        foreach (var w in Apps.WindowsOf(pid, true))
        {
            if (w.Minimized) continue;
            if (pt.X >= w.Rect.Left && pt.X < w.Rect.Right && pt.Y >= w.Rect.Top && pt.Y < w.Rect.Bottom)
                return w.HWnd;
        }
        return IntPtr.Zero;
    }

    static void MouseEvent(uint flags, int data)
    {
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].mi = new MOUSEINPUT { dx = 0, dy = 0, mouseData = (uint)data, dwFlags = flags, time = 0, dwExtraInfo = Input.AGENT_MARK };
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    // ---------------------------------------------------------------- scroll
    internal static object Scroll(Dictionary<string, object> p)
    {
        int pid; Process proc; AutomationElement el = null;
        if (p.ContainsKey("ref") || p.ContainsKey("selector")) el = Act.Target(p, out pid, out proc);
        else { string how; proc = Apps.Resolve(p, out how); pid = proc.Id; Guard.TouchApp(proc); }
        Custody.AssertAgentMayAct(pid, "scroll");

        int dy = Helper.IntOr(p, "dy", -5), dx = Helper.IntOr(p, "dx", 0);

        // 优先走 AX：应用自己的滚动接口，零代价
        if (el != null)
        {
            object o;
            var scrollHost = el;
            for (int i = 0; i < 4 && scrollHost != null; i++)
            {
                if (scrollHost.TryGetCurrentPattern(ScrollPattern.Pattern, out o))
                {
                    var sp = (ScrollPattern)o;
                    double from = sp.Current.VerticalScrollPercent;
                    try
                    {
                        var vAmt = dy == 0 ? ScrollAmount.NoAmount : (dy < 0 ? ScrollAmount.SmallIncrement : ScrollAmount.SmallDecrement);
                        var hAmt = dx == 0 ? ScrollAmount.NoAmount : (dx > 0 ? ScrollAmount.SmallIncrement : ScrollAmount.SmallDecrement);
                        for (int n = 0; n < Math.Max(Math.Abs(dy), Math.Abs(dx)); n++) sp.Scroll(hAmt, vAmt);
                        Custody.NoteAction(pid, "滚动");
                        return new Dictionary<string, object> { { "method", "ax_scrollbar" }, { "from", from }, { "to", sp.Current.VerticalScrollPercent } };
                    }
                    catch { }
                }
                scrollHost = TreeWalker.RawViewWalker.GetParent(scrollHost);
            }
        }

        Win32.POINT pt;
        if (el != null) pt = PointFor(el);
        else if (p.ContainsKey("x") && p.ContainsKey("y")) pt = new Win32.POINT { X = (int)Helper.DblOr(p, "x", 0), Y = (int)Helper.DblOr(p, "y", 0) };
        else
        {
            var wins = Apps.WindowsOf(pid, false);
            if (wins.Count == 0) throw new HelperError("no_windows: nothing to scroll" + Tree.EnvSnapshot());
            var r = wins[0].Rect;
            pt = new Win32.POINT { X = (r.Left + r.Right) / 2, Y = (r.Top + r.Bottom) / 2 };
        }

        var target = TargetWindowOfPid(pt, pid);
        if (target != IntPtr.Zero)
        {
            target = DeepestChildAt(target, pt);   // 滚轮也要给真正在那个像素上的控件
            AssertCanPost(target, proc);
            // 滚轮消息的 lParam 是**屏幕坐标**，不是客户区坐标——和其它鼠标消息不一样。
            // 传客户区坐标的话，控件按屏幕坐标去解释，会以为指针在别处。
            var lp = MakeLParam(pt.X, pt.Y);
            if (dy != 0)
            {
                int delta = dy * 120;   // WHEEL_DELTA；dy 负数 = 向下翻页（与 mac 一致）
                Win32.PostMessageW(target, WM_MOUSEWHEEL, new IntPtr(delta << 16), lp);
            }
            if (dx != 0) Win32.PostMessageW(target, WM_MOUSEHWHEEL, new IntPtr((dx * 120) << 16), lp);
            Custody.NoteAction(pid, "滚动");
            return new Dictionary<string, object> {
                { "scrolled", new List<object> { dx, dy } }, { "at", new List<object> { pt.X, pt.Y } },
                { "method", "event_record" }, { "activated", false }, { "window", target.ToInt64() } };
        }

        // 顺序要紧：**先**判有没有人在用鼠标，**再**去移光标。
        // 反过来写的话，我们自己刚把光标挪到 pt，紧接着断言「光标没动过」——
        // 除非用户的光标本来就在 3px 内，否则**必然**抛 interference_aborted，
        // 报告「有人在用这台机器」而其实没有。假的理由比失败本身更坏：
        // 它让调用方为了一个不存在的原因收手。（click 路径是先判后移，对的。）
        var before = CursorNow();
        AssertNoInterference(before, "preparing to scroll");
        Win32.SetCursorPos(pt.X, pt.Y);
        if (dy != 0) MouseEvent(MOUSEEVENTF_WHEEL, dy * 120);
        if (dx != 0) MouseEvent(MOUSEEVENTF_HWHEEL, dx * 120);
        Win32.SetCursorPos(before.X, before.Y);
        Custody.NoteAction(pid, "滚动");
        return new Dictionary<string, object> {
            { "scrolled", new List<object> { dx, dy } }, { "at", new List<object> { pt.X, pt.Y } },
            { "method", "hid_activated" }, { "activated", false }, { "interference", null } };
    }

    // ---------------------------------------------------------------- drag
    internal static object Drag(Dictionary<string, object> p)
    {
        Win32.POINT from, to; int pid;
        Process proc = null;
        pid = ResolveEnd(p, "from", out from, ref proc);
        int pid2 = ResolveEnd(p, "to", out to, ref proc);
        if (pid == 0) pid = pid2;
        if (pid == 0) throw new HelperError("drag needs a target app (app/pid) or refs/selectors on both ends");
        Custody.AssertAgentMayAct(pid, "drag");

        var wFrom = TargetWindowOfPid(from, pid);
        var wTo = TargetWindowOfPid(to, pid);
        if (wFrom != IntPtr.Zero && wFrom == wTo)
        {
            // 同一个窗口内：走消息队列，不抢焦点
            AssertCanPost(wFrom, Process.GetProcessById(pid));   // 拖到一半才发现送不进去最糟
            var c0 = ToClient(wFrom, from); var c1 = ToClient(wFrom, to);
            Win32.PostMessageW(wFrom, WM_MOUSEMOVE, IntPtr.Zero, MakeLParam(c0.X, c0.Y));
            Win32.PostMessageW(wFrom, WM_LBUTTONDOWN, new IntPtr(MK_LBUTTON), MakeLParam(c0.X, c0.Y));
            for (int i = 1; i <= 8; i++)
            {
                int x = c0.X + (c1.X - c0.X) * i / 8, y = c0.Y + (c1.Y - c0.Y) * i / 8;
                Win32.PostMessageW(wFrom, WM_MOUSEMOVE, new IntPtr(MK_LBUTTON), MakeLParam(x, y));
                Thread.Sleep(16);
            }
            Win32.PostMessageW(wFrom, WM_LBUTTONUP, IntPtr.Zero, MakeLParam(c1.X, c1.Y));
            Custody.NoteAction(pid, "拖拽");
            return new Dictionary<string, object> {
                { "from", new List<object> { from.X, from.Y } }, { "to", new List<object> { to.X, to.Y } },
                { "method", "event_record" }, { "activated", false }, { "window", wFrom.ToInt64() } };
        }

        // 跨窗口：只能走真实鼠标
        var before = CursorNow();
        var prevFg = Win32.GetForegroundWindow();
        var wins = Apps.WindowsOf(pid, false);
        if (wins.Count > 0) Win32.SetForegroundWindow(wins[0].HWnd);
        Thread.Sleep(60);
        AssertNoInterference(before, "dragging");
        Win32.SetCursorPos(from.X, from.Y);
        MouseEvent(MOUSEEVENTF_LEFTDOWN, 0);
        for (int i = 1; i <= 12; i++)
        {
            Win32.SetCursorPos(from.X + (to.X - from.X) * i / 12, from.Y + (to.Y - from.Y) * i / 12);
            Thread.Sleep(16);
        }
        MouseEvent(MOUSEEVENTF_LEFTUP, 0);
        Win32.SetCursorPos(before.X, before.Y);
        if (prevFg != IntPtr.Zero) Win32.SetForegroundWindow(prevFg);
        Custody.NoteAction(pid, "拖拽");
        return new Dictionary<string, object> {
            { "from", new List<object> { from.X, from.Y } }, { "to", new List<object> { to.X, to.Y } },
            { "method", "hid_activated" }, { "activated", true }, { "interference", null } };
    }

    static int ResolveEnd(Dictionary<string, object> p, string prefix, out Win32.POINT pt, ref Process proc)
    {
        var rf = Helper.StrOr(p, prefix + "_ref", null);
        var sel = Helper.StrOr(p, prefix + "_selector", null);
        if (!string.IsNullOrEmpty(rf) || !string.IsNullOrEmpty(sel))
        {
            var sub = new Dictionary<string, object>(p);
            sub.Remove("ref"); sub.Remove("selector");
            if (!string.IsNullOrEmpty(rf)) sub["ref"] = rf; else sub["selector"] = sel;
            int pid; Process pr;
            var el = Act.Target(sub, out pid, out pr);
            proc = pr;
            pt = PointFor(el);
            return pid;
        }
        pt = new Win32.POINT { X = (int)Helper.DblOr(p, prefix + "_x", 0), Y = (int)Helper.DblOr(p, prefix + "_y", 0) };
        if (!p.ContainsKey(prefix + "_x") || !p.ContainsKey(prefix + "_y"))
            throw new HelperError("drag needs " + prefix + "_ref, " + prefix + "_selector, or " + prefix + "_x/" + prefix + "_y");
        if (proc == null && (p.ContainsKey("app") || p.ContainsKey("pid")))
        { string how; proc = Apps.Resolve(p, out how); Guard.TouchApp(proc); return proc.Id; }
        return proc != null ? proc.Id : 0;
    }
}
