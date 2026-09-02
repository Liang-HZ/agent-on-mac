// AX 动作层：do / ax。
//
// 只走 UI Automation，不碰指针、不抢焦点、不激活应用——因此用户可以继续用他自己的
// 前台窗口，而且这条路不会被他的鼠标打断。走不通就**报错并说明这个元素接受什么**，
// 绝不悄悄降级成合成点击（那要付「窗口可见 + 抢焦点 + 可能被打断」的代价，
// 是调用方的判断，不是封装替它做的选择）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

static class Act
{
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    static readonly IntPtr HWND_TOP = IntPtr.Zero;
    const uint SWP_NOMOVE = 0x0002, SWP_NOSIZE = 0x0001, SWP_NOACTIVATE = 0x0010;
    [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetFocus();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    /// 聚焦一个元素而**不抢用户的前台**。
    ///
    /// UI Automation 的 AutomationElement.SetFocus() 内部会调 SetForegroundWindow：
    /// 实测它把前台从用户正在用的窗口抢到了目标应用——这直接违反本项目的核心承诺
    /// （「你继续用你的前台应用，agent 在后台干它的活」）。
    /// 所以走 Win32 那条路：AttachThreadInput 接上目标线程的输入状态后调 SetFocus，
    /// 只改**那个线程内部**的键盘焦点，不动前台。元素没有窗口句柄（自绘控件）时
    /// 才回落到 UIA，并在结果里**写明它抢了焦点**——不悄悄付这个代价。
    // agent 明说要聚焦的那个控件（按 pid 记）。
    //
    // Windows 的键盘焦点系在**前台窗口**上：把前台还给用户之后，目标应用的线程就
    // 不再"有焦点"，GetFocus 什么也问不出来。但我们并不需要它有焦点——WM_CHAR 投给
    // 那个控件的窗口句柄照样进得去。所以记下 agent 聚焦的是谁，后续 type/key 直投它。
    // 这也正是 mac 侧的契约：「输入去往应用当前聚焦的东西，所以先 focus 它」。
    static readonly Dictionary<int, IntPtr> AgentFocus = new Dictionary<int, IntPtr>();
    internal static IntPtr FocusedByAgent(int pid)
    {
        lock (AgentFocus)
        {
            IntPtr h;
            if (!AgentFocus.TryGetValue(pid, out h)) return IntPtr.Zero;
            if (!Win32.IsWindow(h)) { AgentFocus.Remove(pid); return IntPtr.Zero; }
            return h;
        }
    }

    internal static bool Focus(AutomationElement el, Process proc)
    {
        var prevFg = Win32.GetForegroundWindow();
        IntPtr h = IntPtr.Zero;
        var cur = el;
        for (int i = 0; i < 12 && cur != null && h == IntPtr.Zero; i++)
        {
            try { var n = cur.Current.NativeWindowHandle; if (n != 0) h = new IntPtr(n); } catch { }
            if (h == IntPtr.Zero) cur = TreeWalker.RawViewWalker.GetParent(cur);
        }
        bool done = false;
        if (h != IntPtr.Zero)
        {
            uint theirs = GetWindowThreadProcessId(h, IntPtr.Zero), mine = GetCurrentThreadId();
            if (theirs != 0 && AttachThreadInput(mine, theirs, true))
            {
                try { SetFocus(h); done = true; }
                finally { AttachThreadInput(mine, theirs, false); }
            }
            lock (AgentFocus) AgentFocus[proc.Id] = h;   // 记下来：后续 type/key 直投它
        }
        if (!done)
        {
            try { el.SetFocus(); }
            catch (Exception e) { throw new HelperError("ax_set_failed: cannot focus this " + Tree.Role(el) + ": " + e.Message); }
        }
        // SetFocus 会顺带把目标的顶层窗口激活（Win32 的焦点模型里键盘焦点系在前台窗口上，
        // attach 也免不了）。但键盘焦点本身是**线程内部**的属性：把前台还回去，
        // 它不跟着走——用户的窗口仍在最前，而目标应用内部的焦点确实落在我们要的控件上，
        // 后续 type/key 直投那个控件照样进得去。
        if (prevFg != IntPtr.Zero && Win32.GetForegroundWindow() != prevFg)
        {
            ForceForeground(prevFg);
            return Win32.GetForegroundWindow() != prevFg;   // 还不回去才算真抢了
        }
        return false;
    }

    /// 把前台还给某个窗口。后台进程直接调 SetForegroundWindow 会被系统拒绝
    /// （只闪一下任务栏），所以先附着到当前前台线程借到那份权限再调。
    internal static void ForceForeground(IntPtr hwnd)
    {
        uint mine = GetCurrentThreadId();
        var fg = Win32.GetForegroundWindow();
        uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, IntPtr.Zero);
        uint dstThread = GetWindowThreadProcessId(hwnd, IntPtr.Zero);
        bool a1 = fgThread != 0 && fgThread != mine && AttachThreadInput(mine, fgThread, true);
        bool a2 = dstThread != 0 && dstThread != mine && dstThread != fgThread && AttachThreadInput(mine, dstThread, true);
        try
        {
            Win32.SetForegroundWindow(hwnd);
            // **激活 ≠ 抬起**。借到输入权限后 SetForegroundWindow 会把键盘焦点和前台
            // 身份交过来，但 Z 序未必跟着动：实测窗口拿到了前台（GetForegroundWindow
            // 就是它、按键也进得去），却仍然**压在一个全屏窗口底下**——屏幕上那块区域
            // 画的是别人。于是「点它的坐标」点到的是盖在上面那个，而且那一下还会把前台
            // 抢走，看起来就像我们的点击凭空消失了。所以显式抬一次。
            BringWindowToTop(hwnd);
            SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            Thread.Sleep(25);
        }
        finally
        {
            if (a2) AttachThreadInput(mine, dstThread, false);
            if (a1) AttachThreadInput(mine, fgThread, false);
        }
    }

    /// 动作前后看一眼前台。UI Automation 的动作**本身**不激活应用，但应用自己会
    /// （UWP 的按钮尤其如此：Invoke 一下它就把自己抬到最前）。抢了就说，绝不假装
    /// 这次操作没有代价——调用方需要知道用户的前台被动过。托管期间这种自作主张会被
    /// 撤销（见 Custody），托管之外只如实上报。
    internal static IntPtr FgBefore() { return Win32.GetForegroundWindow(); }
    internal static void NoteFg(Dictionary<string, object> result, IntPtr before, Process proc)
    {
        var now = Win32.GetForegroundWindow();
        if (now == before || before == IntPtr.Zero) return;
        result["activated"] = true;
        result["note"] = Helper.FriendlyName(proc) + " brought itself to the front when this ran — the tool did not ask it to." +
            " If the user is working, desktop_session {op:\"hold\"} makes such self-activation get undone.";
    }

    /// ref 或 selector → 元素（selector 用于动作时必须唯一命中）。
    internal static AutomationElement Target(Dictionary<string, object> p, out int pid, out Process proc)
    {
        var rf = Helper.StrOr(p, "ref", null);
        if (!string.IsNullOrEmpty(rf))
        {
            var el = Refs.Get(rf, out pid);
            try { proc = Process.GetProcessById(pid); } catch { throw new HelperError("app_gone: pid " + pid + " is no longer running"); }
            Guard.TouchApp(proc);
            return el;
        }
        var sel = Helper.StrOr(p, "selector", null);
        if (string.IsNullOrEmpty(sel)) throw new HelperError("need `ref` or `selector`");
        string how; proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        var hits = Tree.ResolveSelector(proc, p, sel);
        if (hits.Count > 1)
            throw new HelperError("ambiguous_selector: \"" + sel + "\" matched " + hits.Count +
                " elements; acting on a guess is how the wrong row gets clicked — disambiguate with #N or a tighter predicate");
        pid = proc.Id;
        return hits[0];
    }

    // ---------------------------------------------------------------- do
    internal static object Do(Dictionary<string, object> p)
    {
        int pid; Process proc;
        var el = Target(p, out pid, out proc);
        var applied = new List<object>();

        var action = Helper.StrOr(p, "action", null);
        object setObj; p.TryGetValue("set", out setObj);
        var set = setObj as Dictionary<string, object>;
        bool wantFocus = Helper.Truthy(p, "focus");
        bool wantSelect = Helper.Truthy(p, "select");
        object valueObj; p.TryGetValue("value", out valueObj);

        // 显式的写属性
        if (set != null || valueObj != null || wantFocus || wantSelect)
        {
            var writes = new Dictionary<string, object>();
            if (set != null) foreach (var kv in set) writes[kv.Key] = kv.Value;
            if (valueObj != null) writes["AXValue"] = valueObj;
            if (wantFocus) writes["AXFocused"] = true;
            if (wantSelect) writes["AXSelected"] = true;
            bool stoleFocus = false;
            foreach (var kv in writes)
            {
                if (Tree.StripAX(kv.Key) == "Focused" && Truthyish(kv.Value)) stoleFocus |= Focus(el, proc);
                else SetAttr(el, kv.Key, kv.Value, proc);
                applied.Add(new Dictionary<string, object> { { "set", kv.Key } });
            }
            if (action == null)
            {
                var r = new Dictionary<string, object> { { "ok", true }, { "method", "ax" }, { "applied", applied } };
                // 抢了前台就说出来：这个代价永远显式，不悄悄付
                if (stoleFocus) { r["activated"] = true; r["note"] = "this element has no window handle, so focusing it went through UI Automation, which took the user's foreground"; }
                return r;
            }
        }

        if (action != null)
        {
            Guard.ConfirmForElement(el, proc, "click");
            var fg0 = FgBefore();
            Perform(el, Tree.StripAX(action));
            applied.Add(new Dictionary<string, object> { { "action", "AX" + Tree.StripAX(action) } });
            var res = new Dictionary<string, object> { { "ok", true }, { "method", "ax" }, { "applied", applied } };
            NoteFg(res, fg0, proc);
            return res;
        }

        // 裸 {ref} = 「激活这个」：Press → 选中 → 聚焦
        Guard.ConfirmForElement(el, proc, "click");
        var fgB = FgBefore();
        object o;
        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out o))
        {
            ((InvokePattern)o).Invoke();
            var res = new Dictionary<string, object> { { "ok", true }, { "method", "ax_press" },
                { "applied", new List<object> { new Dictionary<string, object> { { "action", "AXPress" } } } } };
            NoteFg(res, fgB, proc);
            return res;
        }
        if (el.TryGetCurrentPattern(TogglePattern.Pattern, out o))
        {
            ((TogglePattern)o).Toggle();
            var res = new Dictionary<string, object> { { "ok", true }, { "method", "ax_press" },
                { "applied", new List<object> { new Dictionary<string, object> { { "action", "AXPress" } } } } };
            NoteFg(res, fgB, proc);
            return res;
        }
        if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o))
        {
            ((SelectionItemPattern)o).Select();
            var res = new Dictionary<string, object> { { "ok", true }, { "method", "ax_select" },
                { "applied", new List<object> { new Dictionary<string, object> { { "set", "AXSelected" } } } } };
            NoteFg(res, fgB, proc);
            return res;
        }
        if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o))
        {
            var ec = (ExpandCollapsePattern)o;
            if (ec.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) ec.Expand(); else ec.Collapse();
            var res = new Dictionary<string, object> { { "ok", true }, { "method", "ax_press" },
                { "applied", new List<object> { new Dictionary<string, object> { { "action", "AXShowMenu" } } } } };
            NoteFg(res, fgB, proc);
            return res;
        }
        try
        {
            if (el.Current.IsKeyboardFocusable)
            {
                bool stole = Focus(el, proc);
                var r = new Dictionary<string, object> { { "ok", true }, { "method", "ax_focus" },
                    { "applied", new List<object> { new Dictionary<string, object> { { "set", "AXFocused" } } } } };
                if (stole) { r["activated"] = true; r["note"] = "focusing this element went through UI Automation and took the user's foreground"; }
                return r;
            }
        }
        catch (HelperError) { throw; }
        catch { }

        var accepts = Tree.Actions(el);
        throw new HelperError("no_ax_path: this " + Tree.Role(el) + " offers no accessibility action" +
            (accepts.Count > 0 ? " beyond [" + string.Join(", ", accepts) + "]" : "") +
            "; it accepts nothing this tool can do. Use desktop_pointer to click its coordinates — that costs a real mouse event (see its description).");
    }

    static void Perform(AutomationElement el, string action)
    {
        object o;
        switch (action)
        {
            case "Press":
                if (el.TryGetCurrentPattern(InvokePattern.Pattern, out o)) { ((InvokePattern)o).Invoke(); return; }
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out o)) { ((TogglePattern)o).Toggle(); return; }
                break;
            case "Toggle":
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out o)) { ((TogglePattern)o).Toggle(); return; }
                break;
            case "Select":
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o)) { ((SelectionItemPattern)o).Select(); return; }
                break;
            case "ShowMenu":
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o)) { ((ExpandCollapsePattern)o).Expand(); return; }
                break;
            case "Confirm":
                if (el.TryGetCurrentPattern(InvokePattern.Pattern, out o)) { ((InvokePattern)o).Invoke(); return; }
                break;
            case "ScrollToVisible":
                if (el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out o)) { ((ScrollItemPattern)o).ScrollIntoView(); return; }
                break;
            case "Increment":
            case "Decrement":
                if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out o))
                {
                    var rv = (RangeValuePattern)o;
                    var step = rv.Current.SmallChange; if (double.IsNaN(step) || step == 0) step = 1;
                    var v = rv.Current.Value + (action == "Increment" ? step : -step);
                    rv.SetValue(Math.Min(Math.Max(v, rv.Current.Minimum), rv.Current.Maximum));
                    return;
                }
                break;
            case "Expand":
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o)) { ((ExpandCollapsePattern)o).Expand(); return; }
                break;
            case "Collapse":
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o)) { ((ExpandCollapsePattern)o).Collapse(); return; }
                break;
        }
        var accepts = Tree.Actions(el);
        throw new HelperError("ax_action_failed: this " + Tree.Role(el) + " does not offer \"" + action + "\"" +
            (accepts.Count > 0 ? "; it accepts [" + string.Join(", ", accepts) + "]" : "; it accepts no actions"));
    }

    /// 写属性。AXValue 的写入**读回验证**——被应用悄悄丢掉要报 ax_set_ignored。
    internal static void SetAttr(AutomationElement el, string rawName, object value, Process proc)
    {
        var name = Tree.StripAX(rawName);
        object o;
        switch (name)
        {
            case "Focused":
                if (Truthyish(value)) Focus(el, proc);
                return;
            case "Selected":
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o))
                {
                    var sp = (SelectionItemPattern)o;
                    if (Truthyish(value)) sp.Select(); else sp.RemoveFromSelection();
                    return;
                }
                throw new HelperError("ax_set_failed: this " + Tree.Role(el) + " is not selectable");
            case "Value":
            case "SelectedText":
            {
                var text = Convert.ToString(value);
                // 写文本 = 文本注入：过分档闸（终端默认拒绝）
                Guard.TextInput(proc, "set_value");
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out o))
                {
                    var vp = (ValuePattern)o;
                    if (vp.Current.IsReadOnly) throw new HelperError("ax_set_failed: this " + Tree.Role(el) + "'s value is read-only");
                    vp.SetValue(text);
                    Thread.Sleep(50);
                    var back = vp.Current.Value ?? "";
                    if (back != text)
                        throw new HelperError("ax_set_ignored: wrote \"" + Trunc(text) + "\" but the element still reads \"" + Trunc(back) +
                            "\" — the app dropped the write; focus it and use desktop_input instead");
                    return;
                }
                if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out o))
                { ((RangeValuePattern)o).SetValue(Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture)); return; }
                // 多行编辑区只有 TextPattern：能读不能写属性。说清该走哪条路，
                // 而不是丢一句"写不了"——调用方需要知道下一步做什么。
                if (el.TryGetCurrentPattern(TextPattern.Pattern, out o))
                    throw new HelperError("ax_set_failed: this " + Tree.Role(el) + " exposes its text for READING only" +
                        " (TextPattern, no ValuePattern) — no API writes it directly. Focus it (desktop_do {ref, focus:true})" +
                        " and type (desktop_input {text}); to replace existing content, select all first" +
                        " (desktop_input {keys:[\"ctrl+a\"]}).");
                throw new HelperError("ax_set_failed: this " + Tree.Role(el) + " has no writable value");
            }
            case "Expanded":
                if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o))
                { var ec = (ExpandCollapsePattern)o; if (Truthyish(value)) ec.Expand(); else ec.Collapse(); return; }
                throw new HelperError("ax_set_failed: this " + Tree.Role(el) + " does not expand");
            case "SelectedRows":
            case "SelectedChildren":
            {
                var arr = (value is string ? null : value as System.Collections.IEnumerable);
                if (arr == null) throw new HelperError("ax_set_failed: " + rawName + " wants an array of refs");
                bool first = true;
                foreach (var item in arr)
                {
                    var rf = Convert.ToString(item);
                    int rpid; var target = Refs.Get(rf, out rpid);
                    object sp;
                    if (!target.TryGetCurrentPattern(SelectionItemPattern.Pattern, out sp))
                        throw new HelperError("ax_set_failed: " + rf + " is not selectable");
                    if (first) { ((SelectionItemPattern)sp).Select(); first = false; }
                    else ((SelectionItemPattern)sp).AddToSelection();
                }
                return;
            }
        }
        throw new HelperError("ax_set_failed: no writable UI Automation property maps to \"" + rawName +
            "\"; writable here: Value, Focused, Selected, Expanded, SelectedRows");
    }

    static string Trunc(string s) { s = s ?? ""; return s.Length <= 40 ? s : s.Substring(0, 40) + "…"; }
    static bool Truthyish(object v)
    {
        if (v is bool) return (bool)v;
        var s = Convert.ToString(v);
        return s == "true" || s == "1" || s == "yes";
    }

    // ---------------------------------------------------------------- ax（逃生舱）
    internal static object Ax(Dictionary<string, object> p)
    {
        var op = Helper.StrOr(p, "op", "attributes");
        AutomationElement el; int pid; Process proc;
        var rf = Helper.StrOr(p, "ref", null);
        if (!string.IsNullOrEmpty(rf))
        {
            el = Refs.Get(rf, out pid);
            try { proc = Process.GetProcessById(pid); } catch { throw new HelperError("app_gone: pid " + pid + " is gone"); }
            Guard.TouchApp(proc);
        }
        else
        {
            string how; proc = Apps.Resolve(p, out how); pid = proc.Id;
            Guard.TouchApp(proc);
            var root = Helper.StrOr(p, "root", "focused");
            if (root == "menubar")
            {
                Apps.WinInfo mi; var w = Tree.WindowOf(proc, p, out mi);
                var bar = w.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuBar));
                if (bar == null) throw new HelperError("no menu bar in this window");
                el = bar;
            }
            else if (root == "app")
            {
                var wins = Apps.WindowsOf(pid, false);
                if (wins.Count == 0) throw new HelperError("no_windows: no window to start from" + Tree.EnvSnapshot());
                el = Tree.FromHandle(wins[0].HWnd);
            }
            else { Apps.WinInfo fi; el = Tree.WindowOf(proc, p, out fi); }
        }

        switch (op)
        {
            case "attributes":
            {
                var attrs = new List<object>();
                foreach (var a in ReadableAttrs(el))
                    attrs.Add(new Dictionary<string, object> { { "name", a.Key }, { "settable", a.Value } });
                return new Dictionary<string, object> {
                    { "attributes", attrs.Take(60).ToList() }, { "role", "AX" + Tree.Role(el) },
                    { "actions", Tree.Actions(el).Select(a => (object)("AX" + a)).ToList() } };
            }
            case "get":
            {
                var names = Helper.ArrOr(p, "names");
                var values = new Dictionary<string, object>();
                if (names == null) foreach (var kv in ReadableAttrs(el).Take(60)) values[kv.Key] = ReadAttr(el, kv.Key, pid);
                else foreach (var n in names) { var nn = Convert.ToString(n); values[nn] = ReadAttr(el, nn, pid); }
                return new Dictionary<string, object> { { "values", values } };
            }
            case "set":
            {
                var attr = Helper.StrOr(p, "attribute", null);
                if (attr == null) throw new HelperError("op set needs `attribute`");
                object v; p.TryGetValue("value", out v);
                Guard.ConfirmForElement(el, proc, "click");
                SetAttr(el, attr, v, proc);
                return new Dictionary<string, object> { { "ok", true }, { "set", attr } };
            }
            case "actions":
                return new Dictionary<string, object> { { "actions", Tree.Actions(el).Select(a => (object)("AX" + a)).ToList() } };
            case "perform":
            {
                var a = Helper.StrOr(p, "action", null);
                if (a == null) throw new HelperError("op perform needs `action`");
                Guard.ConfirmForElement(el, proc, "click");
                Perform(el, Tree.StripAX(a));
                return new Dictionary<string, object> { { "ok", true }, { "performed", "AX" + Tree.StripAX(a) } };
            }
            case "children":
            {
                int limit = Helper.IntOr(p, "limit", 100);
                var kids = new List<object>(); int i = 0;
                var walker = TreeWalker.RawViewWalker;
                var c = walker.GetFirstChild(el);
                while (c != null && i < limit)
                {
                    var d = new Dictionary<string, object> { { "index", i }, { "ref", Refs.Add(c, pid) }, { "role", "AX" + Tree.Role(c) } };
                    var nm = Tree.Name(c); if (!string.IsNullOrEmpty(nm)) d["name"] = nm;
                    var vv = Tree.ValueOf(c); if (!string.IsNullOrEmpty(vv)) d["value"] = vv.Length > 120 ? vv.Substring(0, 120) + "…" : vv;
                    kids.Add(d); i++;
                    c = walker.GetNextSibling(c);
                }
                return new Dictionary<string, object> { { "count", i }, { "children", kids } };
            }
            case "parent":
            {
                var par = TreeWalker.RawViewWalker.GetParent(el);
                if (par == null) return new Dictionary<string, object> { { "parent", null } };
                return new Dictionary<string, object> { { "parent", new Dictionary<string, object> {
                    { "ref", Refs.Add(par, pid) }, { "role", "AX" + Tree.Role(par) }, { "name", Tree.Name(par) } } } };
            }
        }
        throw new HelperError("unknown ax op \"" + op + "\"; use attributes | get | set | actions | perform | children | parent");
    }

    static List<KeyValuePair<string, bool>> ReadableAttrs(AutomationElement el)
    {
        var res = new List<KeyValuePair<string, bool>>
        {
            new KeyValuePair<string, bool>("AXRole", false),
            new KeyValuePair<string, bool>("AXTitle", false),
            new KeyValuePair<string, bool>("AXDescription", false),
            new KeyValuePair<string, bool>("AXValue", Tree.IsEditable(el)),
            new KeyValuePair<string, bool>("AXEnabled", false),
            new KeyValuePair<string, bool>("AXFocused", true),
            new KeyValuePair<string, bool>("AXSelected", Tree.IsSelectable(el)),
            new KeyValuePair<string, bool>("AXPosition", false),
            new KeyValuePair<string, bool>("AXSize", false),
            new KeyValuePair<string, bool>("AXClassName", false),
            new KeyValuePair<string, bool>("AXAutomationId", false),
            new KeyValuePair<string, bool>("AXFrameworkId", false),
            new KeyValuePair<string, bool>("AXWindow", false),
        };
        return res;
    }

    static object ReadAttr(AutomationElement el, string rawName, int pid)
    {
        var name = Tree.StripAX(rawName);
        try
        {
            switch (name)
            {
                case "Role": return "AX" + Tree.Role(el);
                case "Title": return el.Current.Name;
                case "Description": return el.Current.HelpText;
                case "Value": return Tree.ValueOf(el);
                case "Enabled": return el.Current.IsEnabled;
                case "Focused": return el.Current.HasKeyboardFocus;
                case "Selected": { object o; return el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o) && ((SelectionItemPattern)o).Current.IsSelected; }
                case "Position": { var r = el.Current.BoundingRectangle; return new List<object> { (int)r.X, (int)r.Y }; }
                case "Size": { var r = el.Current.BoundingRectangle; return new List<object> { (int)r.Width, (int)r.Height }; }
                case "ClassName": return el.Current.ClassName;
                case "AutomationId": return el.Current.AutomationId;
                case "FrameworkId": return el.Current.FrameworkId;
                case "Window": return el.Current.NativeWindowHandle;
            }
        }
        catch (Exception e) { return "<unreadable: " + e.Message + ">"; }
        return null;
    }
}
