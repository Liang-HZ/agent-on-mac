// 观察层：query / read_window / menu。
//
// 与 mac 侧同一套镜头分工：
//   query       只留**可操作**的、扁平清单、静态文本折叠成最近可操作祖先的标签
//   read_window 保留惰性结构、不折叠文本、带 path，是「这窗口到底是什么」
// 节点靠**能力**认定不靠角色白名单：有 Invoke/Toggle/ExpandCollapse… 等 pattern、
// 可选中、或值可写的，都是节点——表格行、列表项、自定义卡片因此天然带 ref。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text;
using System.Threading;
using System.Windows.Automation;

static class Tree
{
    // ---------------------------------------------------------------- 角色名
    // UIA ControlType → 与 mac AX 角色同名的短名（Button/Row/TextField…），
    // 这样 selector 与 filter.roles 在两个平台上写法一致。
    static readonly Dictionary<int, string> RoleNames = new Dictionary<int, string>();
    static Tree()
    {
        RoleNames[ControlType.Button.Id] = "Button";
        RoleNames[ControlType.Calendar.Id] = "Calendar";
        RoleNames[ControlType.CheckBox.Id] = "CheckBox";
        RoleNames[ControlType.ComboBox.Id] = "ComboBox";
        RoleNames[ControlType.Edit.Id] = "TextField";
        RoleNames[ControlType.Hyperlink.Id] = "Link";
        RoleNames[ControlType.Image.Id] = "Image";
        RoleNames[ControlType.ListItem.Id] = "Row";
        RoleNames[ControlType.List.Id] = "List";
        RoleNames[ControlType.Menu.Id] = "Menu";
        RoleNames[ControlType.MenuBar.Id] = "MenuBar";
        RoleNames[ControlType.MenuItem.Id] = "MenuItem";
        RoleNames[ControlType.ProgressBar.Id] = "ProgressIndicator";
        RoleNames[ControlType.RadioButton.Id] = "RadioButton";
        RoleNames[ControlType.ScrollBar.Id] = "ScrollBar";
        RoleNames[ControlType.Slider.Id] = "Slider";
        RoleNames[ControlType.Spinner.Id] = "Stepper";
        RoleNames[ControlType.StatusBar.Id] = "StatusBar";
        RoleNames[ControlType.Tab.Id] = "TabGroup";
        RoleNames[ControlType.TabItem.Id] = "Tab";
        RoleNames[ControlType.Text.Id] = "StaticText";
        RoleNames[ControlType.ToolBar.Id] = "Toolbar";
        RoleNames[ControlType.ToolTip.Id] = "ToolTip";
        RoleNames[ControlType.Tree.Id] = "Outline";
        RoleNames[ControlType.TreeItem.Id] = "Row";
        RoleNames[ControlType.Custom.Id] = "Group";
        RoleNames[ControlType.Group.Id] = "Group";
        RoleNames[ControlType.Thumb.Id] = "Thumb";
        RoleNames[ControlType.DataGrid.Id] = "Table";
        RoleNames[ControlType.DataItem.Id] = "Row";
        RoleNames[ControlType.Document.Id] = "TextArea";
        RoleNames[ControlType.SplitButton.Id] = "MenuButton";
        RoleNames[ControlType.Window.Id] = "Window";
        RoleNames[ControlType.Pane.Id] = "Group";
        RoleNames[ControlType.Header.Id] = "Group";
        RoleNames[ControlType.HeaderItem.Id] = "ColumnHeader";
        RoleNames[ControlType.Table.Id] = "Table";
        RoleNames[ControlType.TitleBar.Id] = "TitleBar";
        RoleNames[ControlType.Separator.Id] = "Splitter";
    }

    internal static string Role(AutomationElement el)
    {
        try
        {
            var ct = el.Current.ControlType;
            string n;
            if (ct != null && RoleNames.TryGetValue(ct.Id, out n)) return n;
            return ct == null ? "Unknown" : ct.ProgrammaticName.Replace("ControlType.", "");
        }
        catch { return "Unknown"; }
    }

    internal static string Name(AutomationElement el)
    {
        try { return el.Current.Name ?? ""; } catch { return ""; }
    }

    internal static int Pid(AutomationElement el)
    {
        try { return el.Current.ProcessId; } catch { return 0; }
    }

    internal static System.Windows.Rect Bounds(AutomationElement el)
    {
        try { return el.Current.BoundingRectangle; } catch { return System.Windows.Rect.Empty; }
    }

    internal static string ValueOf(AutomationElement el)
    {
        try
        {
            object vp;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
            {
                var v = ((ValuePattern)vp).Current.Value;
                if (!string.IsNullOrEmpty(v)) return v;
            }
            object rp;
            if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out rp))
                return ((RangeValuePattern)rp).Current.Value.ToString();
            object tp;
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out tp))
                return ((TogglePattern)tp).Current.ToggleState.ToString();
            // 多行编辑区（记事本、编辑器、富文本）不实现 ValuePattern，内容只在
            // TextPattern 里。不读它就等于 agent 看不见自己刚打进去的字。
            object txp;
            if (el.TryGetCurrentPattern(TextPattern.Pattern, out txp))
            {
                var t = ((TextPattern)txp).DocumentRange.GetText(4096);
                if (!string.IsNullOrEmpty(t)) return t;
            }
        }
        catch { }
        return "";
    }

    /// 这个元素能被做什么——mac 侧的 AXActions 对等物，名字对齐（Press/ShowMenu/…）。
    internal static List<string> Actions(AutomationElement el)
    {
        var acts = new List<string>();
        try
        {
            object o;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out o)) acts.Add("Press");
            if (el.TryGetCurrentPattern(TogglePattern.Pattern, out o)) acts.Add("Toggle");
            if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out o)) acts.Add("ShowMenu");
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o)) acts.Add("Select");
            if (el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out o)) acts.Add("ScrollToVisible");
            if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out o)) { acts.Add("Increment"); acts.Add("Decrement"); }
        }
        catch { }
        return acts;
    }

    internal static bool IsEditable(AutomationElement el)
    {
        try
        {
            object vp;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp)) return !((ValuePattern)vp).Current.IsReadOnly;
            // TextPattern-only 的编辑区（记事本正文即是）也可写——只是要靠打字，
            // 不能靠写属性。这里说 true，desktop_do 的 set 会给出该走哪条路的指引。
            object txp;
            if (el.TryGetCurrentPattern(TextPattern.Pattern, out txp))
            {
                var ct = el.Current.ControlType;
                if (ct == ControlType.Edit || ct == ControlType.Document) return el.Current.IsKeyboardFocusable;
            }
        }
        catch { }
        return false;
    }

    internal static bool IsSelectable(AutomationElement el)
    {
        try { object o; return el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o); } catch { return false; }
    }

    /// 节点认定：**能力**而非角色。有非平凡动作、可选中、或值可写 → 是节点。
    internal static bool IsActionable(AutomationElement el)
    {
        var acts = Actions(el);
        if (acts.Any(a => a != "ScrollToVisible")) return true;
        if (IsEditable(el)) return true;
        try { if (el.Current.IsKeyboardFocusable && Role(el) != "StaticText") return true; } catch { }
        // 禁用的控件**仍然是节点**，只是标着 disabled。
        //
        // UIA 不给禁用控件报可用的模式，也不让它接受键盘焦点，于是上面三条全落空，
        // 它就被「只留可操作」这面镜头整个删掉了。而「保存按钮是灰的」恰恰是调用方
        // 最需要知道的一件事：列表里根本看不见它，agent 只会以为这个按钮不存在，
        // 转头去别处找，或者报告界面坏了。mac 侧禁用时 AXPress 照样在，天然列得出来；
        // 这里把等价的判断补回去。
        try { if (!el.Current.IsEnabled && InteractiveRole(Role(el))) return true; } catch { }
        return false;
    }

    /// 「本来就是拿来操作的」那些角色——用于禁用控件的兜底认定。
    static bool InteractiveRole(string role)
    {
        switch (role)
        {
            case "Button": case "CheckBox": case "RadioButton": case "ComboBox":
            case "TextField": case "MenuItem": case "Link": case "Tab": case "Row":
            case "Slider": case "Stepper": case "SplitButton": case "TreeItem":
                return true;
            default: return false;
        }
    }

    static bool Enabled(AutomationElement el) { try { return el.Current.IsEnabled; } catch { return true; } }
    static bool Focused(AutomationElement el) { try { return el.Current.HasKeyboardFocus; } catch { return false; } }
    static bool Selected(AutomationElement el)
    {
        try { object o; if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out o)) return ((SelectionItemPattern)o).Current.IsSelected; }
        catch { }
        return false;
    }
    static bool OffScreen(AutomationElement el) { try { return el.Current.IsOffscreen; } catch { return false; } }

    // ---------------------------------------------------------------- 窗口选择
    /// 真窗口：有标题或有面积。没有这道过滤，「第 1 个窗口」会指向输入法宿主
    /// 那种 0×0 的管道窗口，读出来是空的，看起来就像应用坏了。
    internal static List<Apps.WinInfo> RealWindows(int pid)
    {
        // 退化窗口要挡在门外，**哪怕它有标题**。很多应用带着 1×1 的隐形辅助窗口
        // （GDI+ 渲染窗、IME 组合窗、消息专用窗），而它们往往还起了个像模像样的名字
        // ——实测 fixture 的 "GDI+ Window (aom-fixture.exe)" 就是 [0,0,1,1]。
        // 只看「有标题」会把它当成正经窗口，于是 activate 去激活它：前台确实换成了
        // 这个进程（GetForegroundWindow 的 pid 对得上），用户看得见的那扇窗却仍然
        // 压在别人下面——「激活成功了但什么也没发生」。
        return Apps.WindowsOf(pid, true).Where(w =>
            w.Minimized ||
            (w.Rect.Right - w.Rect.Left > 8 && w.Rect.Bottom - w.Rect.Top > 8 &&
             (!string.IsNullOrEmpty(w.Title) || w.Visible))).ToList();
    }

    internal static AutomationElement WindowOf(Process proc, Dictionary<string, object> p, out Apps.WinInfo info)
    {
        var wins = RealWindows(proc.Id);
        if (wins.Count == 0) wins = Apps.WindowsOf(proc.Id, true);
        // window_id：来自 overview 的窗口句柄
        object widObj;
        if (p.TryGetValue("window_id", out widObj) && widObj != null)
        {
            var h = new IntPtr(Convert.ToInt64(widObj));
            var hit = wins.FirstOrDefault(w => w.HWnd == h);
            if (hit == null) throw new HelperError("no_windows: window id " + h.ToInt64() + " is not a window of " + Helper.FriendlyName(proc));
            info = hit; return FromHandle(hit.HWnd);
        }
        object wObj; p.TryGetValue("window", out wObj);
        var visible = wins.Where(w => !w.Minimized && w.Visible).ToList();
        var pool = visible.Count > 0 ? visible : wins;
        if (wObj is string)
        {
            var s = ((string)wObj).ToLowerInvariant();
            var hit = pool.FirstOrDefault(w => (w.Title ?? "").ToLowerInvariant().Contains(s));
            if (hit == null) throw new HelperError("no_windows: no window of " + Helper.FriendlyName(proc) + " whose title contains \"" + wObj + "\"");
            info = hit; return FromHandle(hit.HWnd);
        }
        if (wObj != null)
        {
            int idx; try { idx = Convert.ToInt32(wObj); } catch { idx = -1; }
            if (idx < 0 || idx >= wins.Count) throw new HelperError("no_windows: window index " + wObj + " out of range (" + wins.Count + " windows)");
            info = wins[idx]; return FromHandle(wins[idx].HWnd);
        }
        // 缺省：焦点窗口，否则第一个可见窗口
        var fg = Win32.GetForegroundWindow();
        var focused = pool.FirstOrDefault(w => w.HWnd == fg) ?? pool.FirstOrDefault();
        if (focused == null)
            throw new HelperError("no_windows: " + Helper.FriendlyName(proc) + " (pid " + proc.Id + ") has no window on screen" + EnvSnapshot());
        info = focused; return FromHandle(focused.HWnd);
    }

    internal static AutomationElement FromHandle(IntPtr h)
    {
        try { return AutomationElement.FromHandle(h); }
        catch (Exception e) { throw new HelperError("ax_unresponsive: cannot read window " + h.ToInt64() + " through UI Automation: " + e.Message); }
    }

    /// 出错时把现场一起说出来——mac 侧同款诊断，"读不到"和"没东西"必须能分开。
    internal static string EnvSnapshot()
    {
        var fg = Win32.GetForegroundWindow();
        int fpid; Win32.GetWindowThreadProcessId(fg, out fpid);
        string front = "?";
        try { front = Helper.FriendlyName(Process.GetProcessById(fpid)); } catch { }
        return " [environment at the time — screen locked: " + Session.ScreenLocked() +
               "; session on console: " + Session.OnConsole() + "; frontmost: " + front + "]";
    }

    // ---------------------------------------------------------------- 节点模型
    class Node
    {
        public AutomationElement El;
        public string Ref;
        public string Role, Name, Desc, Value, Text;
        public System.Windows.Rect Rect;
        public List<string> Acts;
        public bool Disabled, Focused, Selected, Editable, Off;
    }

    static Dictionary<string, object> Describe(Node n, bool verbose, int maxText)
    {
        var d = new Dictionary<string, object> { { "ref", n.Ref }, { "role", n.Role } };
        if (!string.IsNullOrEmpty(n.Name)) d["name"] = Trunc(n.Name, maxText);
        if (!string.IsNullOrEmpty(n.Desc)) d["desc"] = Trunc(n.Desc, maxText);
        if (!string.IsNullOrEmpty(n.Value)) d["value"] = Trunc(n.Value, verbose ? 400 : 120);
        if (!string.IsNullOrEmpty(n.Text)) d["text"] = Trunc(n.Text, maxText);
        if (n.Disabled) d["disabled"] = true;
        if (n.Focused) d["focused"] = true;
        if (n.Selected) d["selected"] = true;
        if (n.Editable) d["editable"] = true;
        var acts = verbose ? n.Acts : n.Acts.Where(a => a != "Press" && a != "ShowMenu" && a != "ScrollToVisible").ToList();
        if (acts.Count > 0) d["actions"] = acts.Cast<object>().ToList();
        if (verbose)
        {
            if (!n.Rect.IsEmpty) d["frame"] = RectArr(n.Rect);
            var vis = VisibleRect(n.Rect);
            if (vis.HasValue) d["visible"] = RectArr(vis.Value);
            else d["offscreen"] = true;
        }
        else if (n.Off) d["offscreen"] = true;
        return d;
    }

    internal static List<object> RectArr(System.Windows.Rect r)
    {
        return new List<object> { (int)Math.Round(r.X), (int)Math.Round(r.Y), (int)Math.Round(r.Width), (int)Math.Round(r.Height) };
    }

    /// 屏幕上真正露出来的那块——desktop_pointer 唯一能用的几何。
    internal static System.Windows.Rect? VisibleRect(System.Windows.Rect r)
    {
        if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) return null;
        foreach (var s in System.Windows.Forms.Screen.AllScreens)
        {
            var b = s.Bounds;
            var scr = new System.Windows.Rect(b.X, b.Y, b.Width, b.Height);
            var inter = System.Windows.Rect.Intersect(scr, r);
            if (!inter.IsEmpty && inter.Width > 1 && inter.Height > 1) return inter;
        }
        return null;
    }

    static string Trunc(string s, int max)
    {
        if (string.IsNullOrEmpty(s)) return s;
        s = s.Replace("\r", " ").Replace("\n", " ").Trim();
        return s.Length <= max ? s : s.Substring(0, max) + "…";
    }

    static List<AutomationElement> Children(AutomationElement el)
    {
        var list = new List<AutomationElement>();
        try
        {
            var walker = TreeWalker.RawViewWalker;
            var c = walker.GetFirstChild(el);
            int guard = 0;
            while (c != null && guard++ < 2000) { list.Add(c); c = walker.GetNextSibling(c); }
        }
        catch { }
        return list;
    }

    // ---------------------------------------------------------------- query
    static readonly Dictionary<int, Dictionary<string, bool>> LastSignatures = new Dictionary<int, Dictionary<string, bool>>();

    internal static object Query(Dictionary<string, object> p)
    {
        object untilObj; p.TryGetValue("until", out untilObj);
        if (untilObj != null) return QueryUntil(p, untilObj);
        return QueryOnce(p);
    }

    static object QueryOnce(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);

        var selector = Helper.StrOr(p, "selector", null);
        if (!string.IsNullOrEmpty(selector)) return QuerySelector(p, proc, selector);

        int max = Helper.IntOr(p, "max", 200);
        int maxPerContainer = Helper.IntOr(p, "max_per_container", Math.Max(10, max / 4));
        int maxDepth = Helper.IntOr(p, "max_depth", 40);
        int maxTexts = Helper.IntOr(p, "max_texts", 40);
        bool verbose = Helper.StrOr(p, "fields", "compact") != "compact";
        var scope = Helper.StrOr(p, "scope", "window");

        object fObj; p.TryGetValue("filter", out fObj);
        var filter = fObj as Dictionary<string, object> ?? new Dictionary<string, object>();
        var roles = Helper.ArrOr(filter, "roles");
        var roleSet = roles == null || roles.Count == 0 ? null
            : new HashSet<string>(roles.Select(r => StripAX(Convert.ToString(r))), StringComparer.OrdinalIgnoreCase);
        var textFilter = filter.ContainsKey("text") ? Convert.ToString(filter["text"]) : null;
        bool actionableOnly = !(filter.ContainsKey("actionable") && filter["actionable"] is bool && !(bool)filter["actionable"]);
        bool focusedOnly = filter.ContainsKey("focused") && filter["focused"] is bool && (bool)filter["focused"];
        bool visibleOnly = filter.ContainsKey("visible") && filter["visible"] is bool && (bool)filter["visible"];

        // 扫描根：container ref / 整个应用 / 一个窗口
        var roots = new List<AutomationElement>();
        string windowTitle = null;
        var containerRef = Helper.StrOr(p, "container", null);
        if (!string.IsNullOrEmpty(containerRef))
        {
            int rpid; var el = Refs.Get(containerRef, out rpid);
            if (rpid != proc.Id) throw new HelperError("container " + containerRef + " belongs to pid " + rpid + ", not " + proc.Id);
            roots.Add(el);
        }
        else if (scope == "app")
        {
            foreach (var w in Apps.WindowsOf(proc.Id, false)) { try { roots.Add(FromHandle(w.HWnd)); } catch { } }
            if (roots.Count == 0) throw new HelperError("no_windows: " + Helper.FriendlyName(proc) + " has no window on screen" + EnvSnapshot());
        }
        else
        {
            Apps.WinInfo info; var w = WindowOf(proc, p, out info);
            roots.Add(w); windowTitle = info.Title;
        }

        var nodes = new List<Node>();
        var texts = new List<string>();
        var containers = new List<Dictionary<string, object>>();
        int visited = 0, truncated = 0, textsDropped = 0;
        int visitCap = Math.Max(20000, max * 40);

        foreach (var root in roots)
            Walk(root, 0, maxDepth, nodes, texts, containers, ref visited, ref truncated, ref textsDropped,
                 max, maxPerContainer, maxTexts, visitCap, roleSet, textFilter, actionableOnly, focusedOnly, visibleOnly, proc.Id);

        // 「空结果」必须带原因：读不到 ≠ 没东西
        if (nodes.Count == 0 && visited <= 1)
        {
            if (Session.ScreenLocked())
                throw new HelperError("ax_session_unavailable: the screen is locked; UI Automation cannot read windows" + EnvSnapshot());
        }

        var result = new Dictionary<string, object>
        {
            { "app", Helper.AppInfo(proc, Helper.IsFrontmost(proc.Id)) },
            { "stats", new Dictionary<string, object> {
                { "visited", visited }, { "emitted", nodes.Count }, { "truncated", truncated },
                // 被 per-container 限额挤掉的也算**没读全**。原来只看 truncated，
                // 于是限额悄悄吃掉一批元素之后照样回报 complete:true——
                // 调用方据此认定「这个窗口就这些东西」，而它要找的按钮明明在那儿。
                // containers 非空 ⟺ 确实有元素被挤掉了（每条都指路到可 scope 的 ref）。
                { "textsDropped", textsDropped }, { "complete", truncated == 0 && containers.Count == 0 } } },
        };
        if (windowTitle != null) result["window"] = windowTitle;
        if (!string.IsNullOrEmpty(containerRef)) result["scopedTo"] = containerRef;

        // diff：只回报「刚才那下改变了什么」
        if (Helper.Truthy(p, "diff"))
        {
            var sig = new Dictionary<string, bool>();
            foreach (var n in nodes) sig[Signature(n)] = true;
            Dictionary<string, bool> prev;
            lock (LastSignatures)
            {
                LastSignatures.TryGetValue(proc.Id, out prev);
                LastSignatures[proc.Id] = sig;
            }
            if (prev == null) { result["diff"] = new Dictionary<string, object> { { "baseline", true } }; result["nodes"] = nodes.Select(n => (object)Describe(n, verbose, 200)).ToList(); }
            else
            {
                var added = nodes.Where(n => !prev.ContainsKey(Signature(n))).ToList();
                var removed = prev.Keys.Where(k => !sig.ContainsKey(k)).Take(40).ToList();
                result["diff"] = new Dictionary<string, object> {
                    { "added", added.Select(n => (object)Describe(n, verbose, 200)).ToList() },
                    { "removed", removed.Cast<object>().ToList() },
                    { "unchanged", added.Count == 0 && removed.Count == 0 } };
            }
        }
        else result["nodes"] = nodes.Select(n => (object)Describe(n, verbose, 200)).ToList();

        if (texts.Count > 0) result["texts"] = texts.Cast<object>().ToList();
        if (containers.Count > 0) result["containers"] = containers.Take(8).Cast<object>().ToList();
        if (truncated > 0)
            result["hint"] = "truncated: scope to a container ref (container:\"ref_N\") or use a selector — a bigger max is not the answer";
        if (nodes.Count == 0 && truncated == 0)
            result["hint"] = "no actionable elements here; try filter.actionable:false, desktop_read_window for the structural tree, or check overlays with desktop_overview";
        return result;
    }

    static string Signature(Node n)
    {
        return string.Join("", new[] { n.Role, n.Name, n.Desc, n.Value, n.Text, n.Disabled ? "d" : "" });
    }

    internal static string StripAX(string s)
    {
        if (string.IsNullOrEmpty(s)) return s;
        return s.StartsWith("AX", StringComparison.Ordinal) ? s.Substring(2) : s;
    }

    static void Walk(AutomationElement el, int depth, int maxDepth,
        List<Node> nodes, List<string> texts, List<Dictionary<string, object>> containers,
        ref int visited, ref int truncated, ref int textsDropped,
        int max, int maxPerContainer, int maxTexts, int visitCap,
        HashSet<string> roleSet, string textFilter, bool actionableOnly, bool focusedOnly, bool visibleOnly, int pid)
    {
        if (depth > maxDepth || visited >= visitCap) return;
        visited++;
        if (nodes.Count >= max) { truncated++; return; }

        var kids = Children(el);
        var role = Role(el);
        bool actionable = IsActionable(el);

        if (actionable || !actionableOnly)
        {
            var name = Name(el);
            var val = ValueOf(el);
            string desc = null;
            try { desc = el.Current.HelpText; } catch { }
            // 静态文本折叠：把子树里的文本收成这个可操作节点的标签
            var folded = actionable ? FoldText(el, kids) : null;

            bool pass = true;
            if (roleSet != null && !roleSet.Contains(role)) pass = false;
            if (pass && textFilter != null)
            {
                var hay = ((name ?? "") + " " + (val ?? "") + " " + (desc ?? "") + " " + (folded ?? "")).ToLowerInvariant();
                if (!hay.Contains(textFilter.ToLowerInvariant())) pass = false;
            }
            if (pass && focusedOnly && !Focused(el)) pass = false;
            var rect = Bounds(el);
            if (pass && visibleOnly && (OffScreen(el) || !VisibleRect(rect).HasValue)) pass = false;

            if (pass && (actionable || !actionableOnly))
            {
                // 一个容器不许吃掉整份预算
                nodes.Add(new Node
                {
                    El = el, Ref = Refs.Add(el, pid), Role = role, Name = name, Desc = desc, Value = val,
                    Text = folded, Rect = rect, Acts = Actions(el), Disabled = !Enabled(el),
                    Focused = Focused(el), Selected = Selected(el), Editable = IsEditable(el), Off = OffScreen(el),
                });
            }
        }
        else if (role == "StaticText" && !actionableOnly)
        {
            var t = Name(el);
            if (!string.IsNullOrEmpty(t)) { if (texts.Count < maxTexts) texts.Add(Trunc(t, 120)); else textsDropped++; }
        }

        // 大容器：记账并限额，剩下的算 elided（指路到 container 作用域）
        int before = nodes.Count;
        int budget = maxPerContainer;
        int spent = 0, elided = 0;
        foreach (var k in kids)
        {
            if (nodes.Count >= max) { truncated++; break; }
            // 限额**不适用于根**（也就是窗口本身）。
            //
            // 这条限额是为了「一个长列表不许吃掉整份预算、把窗口其余部分挤成不可寻址」。
            // 可它原来在每一层都生效，包括窗口这一层——于是列表花掉窗口那份 max/4 之后，
            // **排在列表后面的每个兄弟都被 elide 掉了**：实测那个禁用按钮和那颗「删除」
            // 按钮就这么整个消失了，而窗口一共才十来个直接子元素。
            // 本该被限住的是列表，结果被限住的是窗口自己，正好办成了这条规则要防的那件事。
            if (depth > 0 && kids.Count > 8 && spent >= budget) { elided++; continue; }
            int n0 = nodes.Count;
            Walk(k, depth + 1, maxDepth, nodes, texts, containers, ref visited, ref truncated, ref textsDropped,
                 max, maxPerContainer, maxTexts, visitCap, roleSet, textFilter, actionableOnly, focusedOnly, visibleOnly, pid);
            spent += nodes.Count - n0;
        }
        if (elided > 0 && containers.Count < 8)
        {
            containers.Add(new Dictionary<string, object> {
                { "ref", Refs.Add(el, pid) }, { "role", role }, { "name", Trunc(Name(el), 60) },
                { "nodes", nodes.Count - before }, { "elided", elided } });
        }
    }

    /// 把可操作节点子树里的静态文本折成一行标签——99 行会话列表读出来就是 99 行
    /// 「谁 + 最后一条消息 + 时间」，每行都能直接 do{select:true}。
    static string FoldText(AutomationElement el, List<AutomationElement> kids)
    {
        var parts = new List<string>();
        int budget = 24;
        Action<AutomationElement, int> rec = null;
        rec = delegate (AutomationElement e, int d)
        {
            if (d > 4 || budget <= 0) return;
            foreach (var c in Children(e))
            {
                if (budget-- <= 0) return;
                if (IsActionable(c)) continue; // 可操作的子元素自己会成为节点，不并进来
                var r = Role(c);
                if (r == "StaticText" || r == "Image")
                {
                    var t = Name(c);
                    if (!string.IsNullOrEmpty(t) && !parts.Contains(t)) parts.Add(t.Trim());
                }
                rec(c, d + 1);
            }
        };
        rec(el, 0);
        if (parts.Count == 0) return null;
        return string.Join(" | ", parts.Where(s => s.Length > 0).Take(12));
    }

    // ---------------------------------------------------------------- selector
    //
    // 语法与 mac 侧逐字一致：
    //   selector := step ("/" step)*
    //   step     := Role? ("[" pred ("," pred)* "]")? ("#" index)?
    //   pred     := key op value      op: "=" 精确 · "~=" 包含 · "^=" 前缀（不分大小写）
    //   key      := role|subrole|name|desc|value|text|focused|selected|editable|enabled
    class Step
    {
        public string Role;
        public List<string[]> Preds = new List<string[]>(); // [key, op, value]
        public int Index = -1;
    }

    static List<Step> ParseSelector(string s)
    {
        var steps = new List<Step>();
        foreach (var raw in s.Split('/'))
        {
            var t = raw.Trim();
            if (t.Length == 0) continue;
            var st = new Step();
            var hash = t.LastIndexOf('#');
            var brOpen = t.IndexOf('[');
            if (hash >= 0 && (brOpen < 0 || hash > t.LastIndexOf(']')))
            {
                int idx;
                if (int.TryParse(t.Substring(hash + 1), out idx)) { st.Index = idx; t = t.Substring(0, hash); }
            }
            brOpen = t.IndexOf('[');
            if (brOpen >= 0)
            {
                var brClose = t.LastIndexOf(']');
                if (brClose < brOpen) throw new HelperError("bad selector: unbalanced [ in \"" + raw + "\"");
                var inner = t.Substring(brOpen + 1, brClose - brOpen - 1);
                st.Role = t.Substring(0, brOpen).Trim();
                foreach (var pred in SplitPreds(inner))
                {
                    var m = System.Text.RegularExpressions.Regex.Match(pred.Trim(), @"^([A-Za-z]+)\s*(\^=|~=|=)\s*(.*)$");
                    if (!m.Success) throw new HelperError("bad selector predicate: \"" + pred + "\"");
                    var val = m.Groups[3].Value.Trim();
                    if (val.Length >= 2 && ((val[0] == '"' && val[val.Length - 1] == '"') || (val[0] == '\'' && val[val.Length - 1] == '\'')))
                        val = val.Substring(1, val.Length - 2);
                    st.Preds.Add(new[] { m.Groups[1].Value.ToLowerInvariant(), m.Groups[2].Value, val });
                }
            }
            else st.Role = t.Trim();
            if (st.Role != null) st.Role = StripAX(st.Role.Trim());
            if (st.Role == "") st.Role = null;
            steps.Add(st);
        }
        if (steps.Count == 0) throw new HelperError("bad selector: empty");
        return steps;
    }

    static List<string> SplitPreds(string inner)
    {
        var res = new List<string>(); var cur = new StringBuilder(); char quote = '\0';
        foreach (var ch in inner)
        {
            if (quote != '\0') { if (ch == quote) quote = '\0'; cur.Append(ch); continue; }
            if (ch == '"' || ch == '\'') { quote = ch; cur.Append(ch); continue; }
            if (ch == ',') { res.Add(cur.ToString()); cur.Clear(); continue; }
            cur.Append(ch);
        }
        if (cur.Length > 0) res.Add(cur.ToString());
        return res;
    }

    static bool Cmp(string have, string op, string want)
    {
        have = have ?? ""; want = want ?? "";
        var h = have.ToLowerInvariant(); var w = want.ToLowerInvariant();
        if (op == "=") return h == w;
        if (op == "~=") return h.Contains(w);
        if (op == "^=") return h.StartsWith(w);
        return false;
    }

    static bool Matches(AutomationElement el, Step st, ref int work)
    {
        if (++work > 60000) throw new HelperError("selector_too_broad: gave up after 60000 element reads; add a role or a tighter predicate");
        if (st.Role != null && !string.Equals(Role(el), st.Role, StringComparison.OrdinalIgnoreCase)) return false;
        foreach (var pr in st.Preds)
        {
            string key = pr[0], op = pr[1], val = pr[2];
            switch (key)
            {
                case "role": if (!Cmp(Role(el), op, val)) return false; break;
                case "subrole": if (!Cmp(Role(el), op, val)) return false; break;
                case "name": if (!Cmp(Name(el), op, val)) return false; break;
                case "desc": { string d = null; try { d = el.Current.HelpText; } catch { } if (!Cmp(d, op, val)) return false; break; }
                case "value": if (!Cmp(ValueOf(el), op, val)) return false; break;
                case "text": if (!Cmp(FoldedFor(el), op, val)) return false; break;
                case "focused": if (Focused(el) != IsTrue(val)) return false; break;
                case "selected": if (Selected(el) != IsTrue(val)) return false; break;
                case "editable": if (IsEditable(el) != IsTrue(val)) return false; break;
                case "enabled": if (Enabled(el) != IsTrue(val)) return false; break;
                default: throw new HelperError("bad selector key \"" + key + "\"; use role subrole name desc value text focused selected editable enabled");
            }
        }
        return true;
    }

    static bool IsTrue(string v) { return v == "true" || v == "1" || v == "yes"; }

    /// text 谓词匹配的是「这一行读起来是什么」——自身 + 子孙的名字/值折叠。
    static string FoldedFor(AutomationElement el)
    {
        var parts = new List<string>();
        var n = Name(el); if (!string.IsNullOrEmpty(n)) parts.Add(n);
        var v = ValueOf(el); if (!string.IsNullOrEmpty(v)) parts.Add(v);
        int budget = 200;
        Action<AutomationElement, int> rec = null;
        rec = delegate (AutomationElement e, int d)
        {
            if (d > 4 || budget <= 0) return;
            foreach (var c in Children(e))
            {
                if (budget-- <= 0) return;
                var t = Name(c); if (!string.IsNullOrEmpty(t)) parts.Add(t);
                var cv = ValueOf(c); if (!string.IsNullOrEmpty(cv)) parts.Add(cv);
                rec(c, d + 1);
            }
        };
        rec(el, 0);
        return string.Join(" ", parts);
    }

    /// 子元素**倒着压栈**，这样弹出来的顺序才是它们本来的顺序。
    ///
    /// 栈是后进先出：顺着压进去，第一个弹出来的是**最后**一个孩子。于是
    /// `TextField#0` 拿到的是最后那个文本框——实测把「第一个输入框」解析成了密码框，
    /// 字就打进了密码框里。`Row#0` 同理会变成最后一行：**点错了行还报成功**，
    /// 正是这套工具最不该出的那种错。#N 必须和 query 列出来的顺序是同一个顺序。
    static void PushChildren(Stack<KeyValuePair<AutomationElement, int>> stack, AutomationElement el, int depth)
    {
        var kids = new List<AutomationElement>(Children(el));
        for (int i = kids.Count - 1; i >= 0; i--)
            stack.Push(new KeyValuePair<AutomationElement, int>(kids[i], depth));
    }

    static List<AutomationElement> Descendants(AutomationElement root, Step st, ref int work)
    {
        var hits = new List<AutomationElement>();
        var stack = new Stack<KeyValuePair<AutomationElement, int>>();
        PushChildren(stack, root, 1);
        int visits = 0;
        while (stack.Count > 0)
        {
            var kv = stack.Pop();
            if (++visits > 20000) break;
            if (kv.Value > 60) continue;
            if (Matches(kv.Key, st, ref work)) { hits.Add(kv.Key); continue; } // 命中后不再往里找（同一步内）
            PushChildren(stack, kv.Key, kv.Value + 1);
        }
        return hits;
    }

    /// selector → 元素列表。不经过节点预算，因此够得着一次读取放不下的元素。
    internal static List<AutomationElement> ResolveSelector(Process proc, Dictionary<string, object> p, string selector)
    {
        var steps = ParseSelector(selector);
        var roots = new List<AutomationElement>();
        var scope = Helper.StrOr(p, "scope", "window");
        if (scope == "app") { foreach (var w in Apps.WindowsOf(proc.Id, false)) { try { roots.Add(FromHandle(w.HWnd)); } catch { } } }
        else { Apps.WinInfo info; roots.Add(WindowOf(proc, p, out info)); }
        if (roots.Count == 0) throw new HelperError("no_windows: " + Helper.FriendlyName(proc) + " has no window on screen" + EnvSnapshot());

        int work = 0;
        var current = roots;
        foreach (var st in steps)
        {
            var next = new List<AutomationElement>();
            foreach (var r in current) next.AddRange(Descendants(r, st, ref work));
            // 去重（同一元素可能被多个根找到）
            var seen = new HashSet<string>(); var dedup = new List<AutomationElement>();
            foreach (var e in next)
            {
                // 用完整 runtime id 去重，不是它的哈希：碰撞会**悄悄吞掉一个命中**，
                // 并让它后面每一个 #N 都错位一格——「点错了行还报成功」的另一种入口。
                string h;
                try { h = string.Join(".", e.GetRuntimeId().Select(x => x.ToString(System.Globalization.CultureInfo.InvariantCulture)).ToArray()); }
                catch { h = "hc:" + e.GetHashCode().ToString(System.Globalization.CultureInfo.InvariantCulture); }
                if (seen.Add(h)) dedup.Add(e);
            }
            if (st.Index >= 0)
            {
                if (st.Index >= dedup.Count)
                    throw new HelperError("selector_no_match: #" + st.Index + " is out of range (" + dedup.Count + " matched)");
                dedup = new List<AutomationElement> { dedup[st.Index] };
            }
            current = dedup;
            if (current.Count == 0) throw new HelperError("selector_no_match: \"" + selector + "\" matched nothing");
        }
        return current;
    }

    static object QuerySelector(Dictionary<string, object> p, Process proc, string selector)
    {
        var hits = ResolveSelector(proc, p, selector);
        bool verbose = Helper.StrOr(p, "fields", "compact") != "compact";
        var nodes = hits.Select(el => (object)Describe(new Node
        {
            El = el, Ref = Refs.Add(el, proc.Id), Role = Role(el), Name = Name(el), Value = ValueOf(el),
            Rect = Bounds(el), Acts = Actions(el), Disabled = !Enabled(el), Focused = Focused(el),
            Selected = Selected(el), Editable = IsEditable(el), Off = OffScreen(el),
        }, verbose, 200)).ToList();
        return new Dictionary<string, object>
        {
            { "app", Helper.AppInfo(proc, Helper.IsFrontmost(proc.Id)) },
            { "nodes", nodes }, { "selector", selector },
            { "stats", new Dictionary<string, object> { { "matched", hits.Count }, { "emitted", nodes.Count }, { "complete", true } } },
        };
    }

    // ---------------------------------------------------------------- until 等待
    //
    // 由 UIA 事件唤醒，不是每 250ms 读一遍：应用说变了才去看。
    static object QueryUntil(Dictionary<string, object> p, object untilObj)
    {
        string mode = "appear"; int timeout = 5000;
        var ud = untilObj as Dictionary<string, object>;
        if (ud != null) { mode = Helper.StrOr(ud, "mode", "appear"); timeout = Helper.IntOr(ud, "timeout_ms", 5000); }
        else if (untilObj is string) mode = (string)untilObj;

        var inner = new Dictionary<string, object>(p); inner.Remove("until");
        var deadline = DateTime.UtcNow.AddMilliseconds(timeout);
        var signal = new ManualResetEventSlim(false);
        AutomationEventHandler evh = delegate (object s, AutomationEventArgs e) { signal.Set(); };
        AutomationPropertyChangedEventHandler pvh = delegate (object s, AutomationPropertyChangedEventArgs e) { signal.Set(); };
        bool subscribed = false;
        string wokeOn = "first-look";
        int looks = 0, attempts = 0;
        object last = null; string lastPrev = null; bool met = false;

        try
        {
            try
            {
                Automation.AddAutomationEventHandler(WindowPattern.WindowOpenedEvent, AutomationElement.RootElement, TreeScope.Subtree, evh);
                Automation.AddAutomationEventHandler(WindowPattern.WindowClosedEvent, AutomationElement.RootElement, TreeScope.Subtree, evh);
                Automation.AddAutomationPropertyChangedEventHandler(AutomationElement.RootElement, TreeScope.Subtree, pvh,
                    ValuePattern.ValueProperty, AutomationElement.NameProperty);
                subscribed = true;
            }
            catch { subscribed = false; } // 订阅不上就退回轮询，不是错误

            while (true)
            {
                attempts++;
                object look;
                try { look = QueryOnce(inner); looks++; }
                catch (HelperError e)
                {
                    // appear/stable 等的就是「窗口还没出来」，这类失败不算异常
                    if (!e.Message.StartsWith("no_windows") || mode == "disappear") throw;
                    look = null;
                }
                if (look != null)
                {
                    last = look;
                    var d = (Dictionary<string, object>)look;
                    var nodeList = d.ContainsKey("nodes") ? d["nodes"] as List<object> : null;
                    int count = nodeList == null ? 0 : nodeList.Count;
                    if (mode == "appear" && count > 0) { met = true; break; }
                    if (mode == "disappear" && count == 0) { met = true; break; }
                    if (mode == "stable")
                    {
                        var sig = Helper.Json.Serialize(nodeList ?? new List<object>());
                        if (lastPrev != null && lastPrev == sig) { met = true; break; }
                        lastPrev = sig;
                    }
                }
                else if (mode == "disappear") { met = true; break; }

                var left = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                if (left <= 0) break;
                signal.Reset();
                // stable 需要固定节拍比较两次读取；其余由通知唤醒，1s 兜底
                int slice = mode == "stable" ? 250 : Math.Min(left, 1000);
                if (signal.Wait(Math.Min(slice, Math.Max(left, 1)))) wokeOn = "notification";
                else if (wokeOn == "first-look") wokeOn = "poll";
            }
        }
        finally
        {
            if (subscribed)
            {
                try { Automation.RemoveAutomationEventHandler(WindowPattern.WindowOpenedEvent, AutomationElement.RootElement, evh); } catch { }
                try { Automation.RemoveAutomationEventHandler(WindowPattern.WindowClosedEvent, AutomationElement.RootElement, evh); } catch { }
                try { Automation.RemoveAutomationPropertyChangedEventHandler(AutomationElement.RootElement, pvh); } catch { }
            }
            signal.Dispose();
        }

        if (last == null)
            throw new HelperError("no_windows: nothing to look at while waiting (" + mode + ")" + EnvSnapshot());
        var res = (Dictionary<string, object>)last;
        res["until"] = new Dictionary<string, object> {
            { "mode", mode }, { "met", met }, { "attempts", attempts }, { "looks", looks }, { "wokeOn", wokeOn } };
        return res;
    }

    // ---------------------------------------------------------------- read_window
    internal static object ReadWindow(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        Apps.WinInfo info; var root = WindowOf(proc, p, out info);

        int maxNodes = Math.Min(Helper.IntOr(p, "max_nodes", 400), 5000);
        int maxDepth = Math.Min(Helper.IntOr(p, "max_depth", 30), 60);
        int timeoutMs = Math.Min(Math.Max(Helper.IntOr(p, "timeout_ms", 10000), 1), 60000);
        bool verbose = Helper.StrOr(p, "fields", "compact") == "full";
        bool includeInert = !(p.ContainsKey("include_inert") && p["include_inert"] is bool && !(bool)p["include_inert"]);
        bool hitTest = !(p.ContainsKey("hit_test") && p["hit_test"] is bool && !(bool)p["hit_test"]);

        // path：只重读那棵子树——截断了就往下钻，不是把预算调大
        var path = Helper.StrOr(p, "path", null);
        var start = root; string scopedToPath = null;
        if (!string.IsNullOrEmpty(path))
        {
            foreach (var seg in path.Split('.'))
            {
                int idx; if (!int.TryParse(seg, out idx)) throw new HelperError("bad path segment \"" + seg + "\"");
                var kids = Children(start);
                if (idx < 0 || idx >= kids.Count)
                    throw new HelperError("path_no_match: \"" + path + "\" no longer resolves (the tree changed) — read the window again");
                start = kids[idx];
            }
            scopedToPath = path;
        }

        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        int emitted = 0, visited = 0; bool timedOut = false, truncated = false;
        var opaque = new List<object>();
        var tree = RwWalk(start, scopedToPath ?? "", 0, maxDepth, maxNodes, deadline, verbose, includeInert,
                          proc.Id, ref emitted, ref visited, ref truncated, ref timedOut, opaque);

        var winDict = new Dictionary<string, object> { { "index", 0 }, { "frame", Helper.Frame(info.Rect) }, { "id", info.HWnd.ToInt64() } };
        if (!string.IsNullOrEmpty(info.Title)) winDict["title"] = info.Title;
        if (info.Minimized) winDict["minimized"] = true;

        var res = new Dictionary<string, object>
        {
            { "app", Helper.AppInfo(proc, Helper.IsFrontmost(proc.Id)) },
            { "window", winDict },
            { "tree", tree },
            { "stats", new Dictionary<string, object> {
                { "visited", visited }, { "emitted", emitted }, { "truncated", truncated },
                { "complete", !truncated && !timedOut }, { "maxDepth", maxDepth }, { "timedOut", timedOut } } },
            { "notes", new List<object>() },
        };
        if (scopedToPath != null) res["scopedToPath"] = scopedToPath;
        if (opaque.Count > 0) res["opaqueRegions"] = opaque;

        // 不信自己：走完树再命中测试扫一遍窗口区域，捞出任何子列表都走不到的元素，
        // 以及**压在这个窗口上的同应用其他窗口**。
        if (hitTest)
        {
            var found = new List<object>(); var others = new List<object>();
            HitSweep(info, proc.Id, found, others);
            if (found.Count > 0) res["hitTestFound"] = found;
            if (others.Count > 0) res["otherWindowsOverThis"] = others;
        }
        return res;
    }

    static Dictionary<string, object> RwWalk(AutomationElement el, string path, int depth, int maxDepth, int maxNodes,
        DateTime deadline, bool verbose, bool includeInert, int pid,
        ref int emitted, ref int visited, ref bool truncated, ref bool timedOut, List<object> opaque)
    {
        visited++;
        if (DateTime.UtcNow > deadline) { timedOut = true; return null; }
        var role = Role(el);
        var rect = Bounds(el);
        var d = new Dictionary<string, object> { { "ref", Refs.Add(el, pid) }, { "role", role }, { "path", path } };
        var name = Name(el); if (!string.IsNullOrEmpty(name)) d["name"] = Trunc(name, verbose ? 400 : 160);
        string help = null; try { help = el.Current.HelpText; } catch { }
        if (!string.IsNullOrEmpty(help)) d["desc"] = Trunc(help, 160);
        var val = ValueOf(el); if (!string.IsNullOrEmpty(val)) d["value"] = Trunc(val, verbose ? 400 : 160);
        if (!rect.IsEmpty) d["frame"] = RectArr(rect);
        if (OffScreen(el)) d["offscreen"] = true;
        var acts = Actions(el); if (acts.Count > 0) d["actions"] = acts.Cast<object>().ToList();
        if (IsSelectable(el)) d["selectable"] = true;
        if (IsEditable(el)) d["editable"] = true;
        if (!Enabled(el)) d["disabled"] = true;
        if (Focused(el)) d["focused"] = true;
        if (Selected(el)) d["selected"] = true;
        emitted++;

        var kids = Children(el);
        if (!includeInert) kids = kids.Where(k => IsActionable(k) || Children(k).Count > 0).ToList();

        // 覆盖真实屏幕面积却一个元素都不暴露 = opaque（web view / 直接绘制的画布），
        // 那不是「空」——这个 API 分不出两者，所以不假装。
        if (kids.Count == 0 && !rect.IsEmpty && rect.Width * rect.Height >= 40000 &&
            (role == "Group" || role == "Pane" || role == "Custom" || role == "Document"))
        {
            d["opaque"] = true;
            opaque.Add(new Dictionary<string, object> { { "ref", d["ref"] }, { "role", role }, { "frame", RectArr(rect) }, { "path", path } });
        }

        if (depth >= maxDepth) { if (kids.Count > 0) d["deeper"] = kids.Count; return d; }

        var children = new List<object>();
        int i = 0;
        foreach (var k in kids)
        {
            if (emitted >= maxNodes) { truncated = true; d["more"] = kids.Count - i; break; }
            if (DateTime.UtcNow > deadline) { timedOut = true; d["more"] = kids.Count - i; break; }
            var cd = RwWalk(k, (path.Length > 0 ? path + "." : "") + i, depth + 1, maxDepth, maxNodes, deadline,
                            verbose, includeInert, pid, ref emitted, ref visited, ref truncated, ref timedOut, opaque);
            if (cd != null) children.Add(cd);
            i++;
        }
        if (children.Count > 0) d["children"] = children;
        return d;
    }

    /// 有界命中测试扫描：找树走不到的元素，和压在本窗口上的同应用其他窗口。
    static void HitSweep(Apps.WinInfo info, int pid, List<object> found, List<object> others)
    {
        var r = info.Rect;
        int w = r.Right - r.Left, h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0) return;
        var seenWin = new HashSet<long>();
        for (int gx = 1; gx <= 8; gx++)
        {
            for (int gy = 1; gy <= 6; gy++)
            {
                int x = r.Left + w * gx / 9, y = r.Top + h * gy / 7;
                var pt = new Win32.POINT { X = x, Y = y };
                var hw = Win32.WindowFromPoint(pt);
                if (hw == IntPtr.Zero) continue;
                int hpid; Win32.GetWindowThreadProcessId(hw, out hpid);
                // 顶层化：找到这个句柄的根窗口
                var top = AutomationElement.FromHandle(hw);
                if (hpid == pid)
                {
                    IntPtr rootH = IntPtr.Zero;
                    try { rootH = new IntPtr(top.Current.NativeWindowHandle); } catch { }
                    // 同应用的**另一个**顶层窗口盖在上面：点这里其实会打到它
                    var owner = Apps.WindowsOf(pid, true).FirstOrDefault(ww => ww.HWnd == hw);
                    if (owner != null && owner.HWnd != info.HWnd && seenWin.Add(owner.HWnd.ToInt64()))
                    {
                        var od = new Dictionary<string, object> {
                            { "ref", Refs.Add(top, pid) }, { "role", Role(top) },
                            { "frame", Helper.Frame(owner.Rect) }, { "at", new List<object> { x, y } } };
                        if (!string.IsNullOrEmpty(owner.Title)) od["title"] = owner.Title;
                        others.Add(od);
                    }
                }
                try
                {
                    var el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                    if (el == null || Pid(el) != pid) continue;
                    if (!IsActionable(el)) continue;
                    var rf = Refs.Add(el, pid);
                    if (found.Any(f => (string)((Dictionary<string, object>)f)["ref"] == rf)) continue;
                    var fd = new Dictionary<string, object> {
                        { "ref", rf }, { "role", Role(el) }, { "via", "hit_test" }, { "at", new List<object> { x, y } } };
                    var nm = Name(el); if (!string.IsNullOrEmpty(nm)) fd["name"] = Trunc(nm, 120);
                    var bb = Bounds(el); if (!bb.IsEmpty) fd["frame"] = RectArr(bb);
                    found.Add(fd);
                }
                catch { }
            }
        }
    }

    // ---------------------------------------------------------------- menu
    //
    // 菜单栏在 AX/UIA 里是棵树，对人是一串路径（"File > Export as PDF…"）。
    // Windows 上菜单形态多样（经典 MenuBar、Ribbon、汉堡按钮），一律按 MenuBar/Menu
    // 控件类型找，找不到就如实说没有——而不是给个空列表假装成功。
    internal static object Menu(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        Guard.TouchApp(proc);
        int maxElements = Helper.IntOr(p, "max_elements", 600);
        Apps.WinInfo info; var win = WindowOf(proc, p, out info);

        var bars = new List<AutomationElement>();
        try
        {
            var cond = new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuBar),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Menu));
            foreach (AutomationElement b in win.FindAll(TreeScope.Descendants, cond)) bars.Add(b);
        }
        catch { }

        var items = new List<object>();
        int count = 0;
        foreach (var bar in bars)
        {
            Action<AutomationElement, string, int> rec = null;
            rec = delegate (AutomationElement el, string prefix, int depth)
            {
                if (count >= maxElements || depth > 6) return;
                foreach (var c in Children(el))
                {
                    if (count >= maxElements) return;
                    var r = Role(c);
                    if (r != "MenuItem" && r != "Menu") { rec(c, prefix, depth + 1); continue; }
                    var nm = Name(c);
                    if (string.IsNullOrEmpty(nm)) continue;
                    var full = prefix.Length > 0 ? prefix + " > " + nm : nm;
                    var d = new Dictionary<string, object> { { "ref", Refs.Add(c, proc.Id) }, { "path", full } };
                    if (!Enabled(c)) d["disabled"] = true;
                    try
                    {
                        object tp;
                        if (c.TryGetCurrentPattern(TogglePattern.Pattern, out tp) &&
                            ((TogglePattern)tp).Current.ToggleState == ToggleState.On) d["checked"] = true;
                    }
                    catch { }
                    try
                    {
                        var acc = c.Current.AccessKey;
                        if (!string.IsNullOrEmpty(acc)) d["shortcut"] = acc;
                    }
                    catch { }
                    items.Add(d); count++;
                    rec(c, full, depth + 1);
                }
            };
            rec(bar, "", 0);
        }

        var res = new Dictionary<string, object>
        {
            { "app", Helper.AppInfo(proc, Helper.IsFrontmost(proc.Id)) },
            { "items", items },
        };
        if (items.Count == 0)
            res["hint"] = "no menu bar found — many Windows apps use a ribbon, a hamburger button, or a right-click context menu instead;" +
                          " find that control with desktop_query and Press it, or use desktop_pointer with button:\"right\"";
        return res;
    }
}
