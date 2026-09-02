// agent-on-mac Windows helper (axd.exe) — UI Automation 版，helper/main.swift 的对等实现。
//
// 协议与 mac 侧完全一致：stdin 每行一个 {id, cmd, params}，stdout 每行一个
// {id, ok, data|error}。错误码是错误信息的前缀约定（stale_ref: / no_windows: /
// blocked_shell_input: …），与 mac 侧逐字对齐——server 和测试按前缀匹配。
// 零第三方依赖：只用 .NET Framework 自带程序集，系统自带 csc.exe 编译一次即可。
//
// 源文件按层拆分（一起编译成一个 exe）：
//   main.cs     协议 + Win32 互操作 + 应用/窗口解析 + ref 注册表 + 命令分发
//   observe.cs  观察层：query / read_window / menu（UIA 树、节点模型、selector、diff、until）
//   act.cs      AX 动作层：do / ax（UIA pattern）
//   input.cs    输入层：type / key / type_shell + 文本注入分档闸
//   pointer.cs  物理通道：click_at / click / scroll / drag（PostMessage 优先，SendInput 回落）
//   session.cs  会话环境：锁屏 / console 检测
//   capture.cs  截图：PrintWindow
//   custody.cs  治理：lock / unlock / status / label / identify + 共享状态
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;

// ---------------------------------------------------------------- Win32 互操作
static class Win32
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder buf, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder buf, int max);
    [DllImport("user32.dll")] public static extern long GetWindowLongPtrW(IntPtr h, int idx);
    // SetLastError：投递失败要问得出**为什么**。UIPI 拒绝时返回 false 且
    // GetLastError == ERROR_ACCESS_DENIED，不带这个标志就只知道失败、不知道原因。
    [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr wParam, IntPtr lParam);
    public const uint WM_NULL = 0x0000;
    [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);

    public const int DWMWA_CLOAKED = 14;
    public const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
    public const int SW_RESTORE = 9;
    public const long WS_EX_TOOLWINDOW = 0x80, WS_EX_TOPMOST = 0x8;
    public const uint WM_CLOSE = 0x0010;

    /// 窗口在别的虚拟桌面 / 被 DWM 隐藏时是 cloaked——屏幕上其实看不见。
    public static bool IsCloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h, DWMWA_CLOAKED, out v, 4) == 0 && v != 0; }
    public static string WindowTitle(IntPtr h) { var sb = new StringBuilder(512); GetWindowTextW(h, sb, 512); return sb.ToString(); }
    public static string WindowClass(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString(); }
}

// ------------------------------------------------------------- 应用与窗口解析
//
// mac 的「应用」是 NSRunningApplication；Windows 没有这一层，等价物是「拥有至少
// 一个顶层窗口的进程」。名字匹配四路：进程名(chrome)、exe 的 ProductName（微信 →
// WeChat 这类中英差异靠它兜住）、窗口标题，按优先级取。
static class Apps
{
    public class WinInfo
    {
        public IntPtr HWnd;
        public int Pid;        // 真正拥有这个界面的进程（UWP 已穿透到应用本身）
        public int HostPid;    // 寄宿进程（非 0 表示这是个寄宿窗口）
        public string Title;
        public string ClassName;
        public Win32.RECT Rect;
        public bool Minimized;
        public bool Visible;   // 可见且未 cloaked
        public bool Cloaked;
    }

    public class AppNotFound : Exception { public AppNotFound(string m) : base(m) { } }

    /// **寄宿窗口的穿透**：UWP / WinUI 应用的顶层窗口属于 ApplicationFrameHost.exe，
    /// 真正的应用（计算器、设置、照片…）是里面那个 CoreWindow 的进程。
    /// 不穿透的话，`app:"计算器"` 找不到，二十个 UWP 应用还会全挤成一个叫
    /// 「Application Frame Host」的东西——这是 Windows 版的跨进程接缝。
    static int RealOwner(IntPtr h, string cls, int pid, out int hostPid)
    {
        hostPid = 0;
        if (cls != "ApplicationFrameWindow") return pid;
        int found = 0;
        Win32.EnumChildWindows(h, delegate (IntPtr child, IntPtr _)
        {
            var ccls = Win32.WindowClass(child);
            if (ccls != "Windows.UI.Core.CoreWindow") return true;
            int cpid; Win32.GetWindowThreadProcessId(child, out cpid);
            if (cpid != 0 && cpid != pid) { found = cpid; return false; }
            return true;
        }, IntPtr.Zero);
        if (found == 0) return pid;
        hostPid = pid;
        return found;
    }

    /// 所有顶层窗口，按 Z 序（EnumWindows 自顶向下）。includeHidden 时连不可见/工具窗口也带上。
    public static List<WinInfo> TopWindows(bool includeHidden)
    {
        var list = new List<WinInfo>();
        Win32.EnumWindows(delegate(IntPtr h, IntPtr _)
        {
            bool vis = Win32.IsWindowVisible(h);
            if (!vis && !includeHidden) return true;
            long ex = Win32.GetWindowLongPtrW(h, Win32.GWL_EXSTYLE);
            if ((ex & Win32.WS_EX_TOOLWINDOW) != 0 && !includeHidden) return true;
            int pid; Win32.GetWindowThreadProcessId(h, out pid);
            bool cloaked = Win32.IsCloaked(h);
            Win32.RECT r; Win32.GetWindowRect(h, out r);
            // 零面积的隐形窗口（很多进程都有）在可见模式下丢掉
            if (!includeHidden && (r.Right - r.Left <= 0 || r.Bottom - r.Top <= 0)) return true;
            var cls = Win32.WindowClass(h);
            int hostPid = 0;
            var real = RealOwner(h, cls, pid, out hostPid);
            list.Add(new WinInfo
            {
                HWnd = h, Pid = real, HostPid = hostPid, Title = Win32.WindowTitle(h), ClassName = cls,
                Rect = r, Minimized = Win32.IsIconic(h), Visible = vis && !cloaked, Cloaked = cloaked,
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static string ProductName(Process proc)
    {
        try
        {
            var vi = proc.MainModule.FileVersionInfo;
            return string.IsNullOrEmpty(vi.FileDescription) ? vi.ProductName : vi.FileDescription;
        }
        catch { return null; } // 32/64 位不匹配或权限不足时读不到，如实放弃
    }

    /// name/pid → 进程。找不到抛 AppNotFound。
    public static Process Resolve(Dictionary<string, object> p, out string how)
    {
        object pidObj;
        if (p.TryGetValue("pid", out pidObj) && pidObj != null)
        {
            how = "pid";
            var pid = Convert.ToInt32(pidObj);
            try { return Process.GetProcessById(pid); }
            catch { throw new AppNotFound("no process with pid " + pid); }
        }
        object appObj; p.TryGetValue("app", out appObj);
        var name = appObj as string;
        if (string.IsNullOrEmpty(name))
        {
            how = "frontmost";
            var fpid = ForegroundPid();
            if (fpid <= 0) throw new AppNotFound("no frontmost application");
            try { return Process.GetProcessById(fpid); }
            catch { throw new AppNotFound("frontmost process is gone"); }
        }
        how = "name";
        var lower = name.ToLowerInvariant();
        var byPid = new Dictionary<int, List<WinInfo>>();
        foreach (var w in TopWindows(false))
        {
            if (w.Pid <= 0) continue;
            if (!byPid.ContainsKey(w.Pid)) byPid[w.Pid] = new List<WinInfo>();
            byPid[w.Pid].Add(w);
        }
        Process exact = null, partial = null, byTitle = null, byProduct = null;
        foreach (var pid in byPid.Keys)
        {
            Process proc;
            try { proc = Process.GetProcessById(pid); } catch { continue; }
            var pn = proc.ProcessName.ToLowerInvariant();
            if (pn == lower || pn + ".exe" == lower) { exact = proc; break; }
            if (partial == null && pn.Contains(lower)) partial = proc;
            if (byProduct == null)
            {
                var prod = ProductName(proc);
                if (prod != null && prod.ToLowerInvariant().Contains(lower)) byProduct = proc;
            }
            if (byTitle == null && byPid[pid].Any(w => (w.Title ?? "").ToLowerInvariant().Contains(lower))) byTitle = proc;
        }
        var hit = exact ?? partial ?? byProduct ?? byTitle;
        if (hit == null)
        {
            // 同名多进程的现场，写进错误信息（mac 侧同款诊断）
            throw new AppNotFound("no running application matching \"" + name + "\"; use apps to list");
        }
        return hit;
    }

    public static List<WinInfo> WindowsOf(int pid, bool includeHidden)
    {
        return TopWindows(includeHidden).Where(w => w.Pid == pid || w.HostPid == pid).ToList();
    }

    /// 前台应用的 pid，同样穿透寄宿窗口（否则 UWP 应用在前台时报的是宿主进程）。
    public static int ForegroundPid()
    {
        var fg = Win32.GetForegroundWindow();
        if (fg == IntPtr.Zero) return 0;
        int pid; Win32.GetWindowThreadProcessId(fg, out pid);
        var cls = Win32.WindowClass(fg);
        int hostPid;
        return RealOwner(fg, cls, pid, out hostPid);
    }
}

// ---------------------------------------------------------------- ref 注册表
//
// ref_N ↔ UIA 元素。和 mac 侧同一契约：ref 在本 helper 进程存活期间**持久有效**
// （跨多次 query 不失效），helper 一重启则全废——那时靠 path/selector 回址。
static class Refs
{
    static readonly object Lock = new object();
    static readonly Dictionary<string, AutomationElement> Map = new Dictionary<string, AutomationElement>();
    static readonly Dictionary<string, int> RefPid = new Dictionary<string, int>();
    // 按**完整 runtime id** 索引，不是它的 32 位哈希。
    // 哈希会碰撞，而这里碰撞的后果是两个不同的元素共用一个 ref_N——
    // 于是 do{ref} 按下的是另一个控件却回报成功，正是「点错了行还报成功」那类错。
    // 多几个字节换掉一整类 bug，划算。
    static readonly Dictionary<string, string> ByRuntimeId = new Dictionary<string, string>();
    static int Next = 1;
    const int Capacity = 8000;

    static string RuntimeKey(AutomationElement el)
    {
        try
        {
            var rid = el.GetRuntimeId();
            return string.Join(".", rid.Select(x => x.ToString(System.Globalization.CultureInfo.InvariantCulture)).ToArray());
        }
        catch { return null; }
    }

    public static string Add(AutomationElement el, int pid)
    {
        lock (Lock)
        {
            var key = RuntimeKey(el);
            if (key != null)
            {
                string existing;
                if (ByRuntimeId.TryGetValue(key, out existing) && Map.ContainsKey(existing))
                    return existing; // 同一元素复用同一 ref（agent-in-chrome 契约）
            }
            var r = "ref_" + Next++;
            Map[r] = el; RefPid[r] = pid;
            if (key != null) ByRuntimeId[key] = r;
            if (Map.Count > Capacity)
            {
                var oldest = "ref_" + (Next - Capacity);
                Map.Remove(oldest); RefPid.Remove(oldest);
            }
            return r;
        }
    }

    public static AutomationElement Get(string r, out int pid)
    {
        lock (Lock)
        {
            AutomationElement el;
            if (!Map.TryGetValue(r, out el))
                throw new HelperError("stale_ref: unknown ref \"" + r + "\" — refs die with this helper; re-query, or address by selector/path");
            pid = RefPid[r];
            // 活性检查：元素消失 → dead_ref
            try { var _ = el.Current.ControlType; }
            catch (ElementNotAvailableException)
            { throw new HelperError("dead_ref: ref \"" + r + "\" points at an element that is gone — re-query"); }
            return el;
        }
    }
}

// 统一错误类型：Message 的前缀即错误码。
class HelperError : Exception { public HelperError(string m) : base(m) { } }

// ------------------------------------------------------------------- 主循环
static class Helper
{
    static readonly object OutLock = new object();
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 128 * 1024 * 1024 };
    static int InFlight = 0;

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    /// **必须在碰任何窗口之前声明 DPI 感知**。否则 Windows 会把 GetWindowRect
    /// 的结果按缩放比例「虚拟化」给我们，而 UI Automation 报的是物理像素——
    /// 实测在 175% 缩放下两者差 1.75 倍，点击会落到别的控件上。
    /// 这不是精度问题，是**两套坐标系**：声明 per-monitor v2 后全都是物理像素。
    static void DeclareDpiAwareness()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { } // PER_MONITOR_AWARE_V2 (Win10 1703+)
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }                 // PROCESS_PER_MONITOR_DPI_AWARE (Win8.1+)
        try { SetProcessDPIAware(); } catch { }                                       // 系统级（Vista+）
    }

    static void Main()
    {
        DeclareDpiAwareness();
        var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        Console.SetOut(stdout);

        string line;
        while ((line = stdin.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            Dictionary<string, object> msg;
            try { msg = Json.Deserialize<Dictionary<string, object>>(line); }
            catch { continue; }
            object idObj; msg.TryGetValue("id", out idObj);
            object cmdObj; msg.TryGetValue("cmd", out cmdObj);
            object paramsObj; msg.TryGetValue("params", out paramsObj);
            var id = idObj;
            var cmd = cmdObj as string ?? "";
            var p = paramsObj as Dictionary<string, object> ?? new Dictionary<string, object>();
            // mac helper 是严格串行的（一个 blocking 命令挡住整条管道，确认面板即如此）。
            // 我们同样串行处理，保证顺序与阻塞语义一致。
            Interlocked.Increment(ref InFlight);
            try { Handle(id, cmd, p); } finally { Interlocked.Decrement(ref InFlight); }
        }
        var deadline = DateTime.UtcNow.AddSeconds(30);
        while (Interlocked.CompareExchange(ref InFlight, 0, 0) > 0 && DateTime.UtcNow < deadline) Thread.Sleep(20);
        // 退场前把自己的共享状态清掉。Environment.Exit 不跑终结器、也不触发 ProcessExit，
        // 所以这一句必须**显式**摆在这里——否则每次干净退出都会在 agents/ 里留下
        // 认领文件和会话 JSON，靠别人「owner 死了就回收」那条路慢慢补，
        // 而那条路本来只是给崩溃兜底的。
        try { Custody.Retire(); } catch { }
        Environment.Exit(0); // stdin EOF：宿主没了，helper 不该独活（拦截随进程存亡）
    }

    static void Handle(object id, string cmd, Dictionary<string, object> p)
    {
        try
        {
            var data = Dispatch(cmd, p);
            Reply(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "data", data } });
        }
        catch (HelperError e)
        {
            Reply(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", e.Message } });
        }
        catch (Apps.AppNotFound e)
        {
            Reply(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", "app_gone: " + e.Message } });
        }
        catch (ElementNotAvailableException)
        {
            Reply(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", "dead_ref: element is gone — re-query" } });
        }
        catch (Exception e)
        {
            Reply(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", "internal: " + e.Message } });
        }
    }

    static void Reply(Dictionary<string, object> msg)
    {
        var s = Json.Serialize(msg);
        lock (OutLock) { Console.Out.Write(s); Console.Out.Write('\n'); }
    }

    static object Dispatch(string cmd, Dictionary<string, object> p)
    {
        switch (cmd)
        {
            case "health": return Health();
            case "apps": return CmdApps();
            case "windows": return CmdWindows(p);
            case "overview": return CmdOverview(p);
            case "query": return Tree.Query(p);
            case "read_window": return Tree.ReadWindow(p);
            case "menu": return Tree.Menu(p);
            case "do": return Act.Do(p);
            case "ax": return Act.Ax(p);
            case "type": return Input.Type(p);
            case "type_shell": return Input.TypeShell(p);
            case "key": return Input.Key(p);
            case "activate": return CmdActivate(p);
            case "open": return CmdOpen(p);
            case "quit": return CmdQuit(p);
            case "click_at": return Pointer.ClickAt(p);
            case "click": return Pointer.SemanticClick(p);
            case "scroll": return Pointer.Scroll(p);
            case "drag": return Pointer.Drag(p);
            case "script": return CmdScript(p);
            case "log": return CmdLog(p);
            case "screenshot": return Capture.Window(p);
            case "lock": return Custody.Lock(p);
            case "unlock": return Custody.Unlock(p);
            case "lock_status": return Custody.Status(p);
            case "set_label": return Custody.SetLabel(p);
            case "identify": return Custody.Identify(p);
            default: throw new HelperError("unknown command: " + cmd);
        }
    }

    // ---------------------------------------------------------------- health
    static object Health()
    {
        // mac 的 axTrusted 是 TCC 授权闸；Windows 的 UIA 默认无需授权，恒 true。
        // backgroundPointer 同理实测：能不能 PostMessage 进目标窗口队列——这里恒 available。
        bool locked = Session.ScreenLocked();
        return new Dictionary<string, object>
        {
            { "version", "0.1.0" },
            { "platform", "windows" },
            { "axTrusted", true },
            { "axUsable", !locked },
            { "screenCapture", true },
            { "pid", Process.GetCurrentProcess().Id },
            { "backgroundPointer", "available" },
            { "backgroundPointerNote", "PostMessage delivers into the target window's queue; no focus/cursor/visibility needed" },
            { "screenLocked", (object)locked },
            { "sessionOnConsole", (object)Session.OnConsole() },
            { "testSeams", new List<object>() },
            { "os", OsVersion() },
        };
    }

    [DllImport("ntdll.dll")] static extern int RtlGetVersion(ref OSVERSIONINFOEXW v);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct OSVERSIONINFOEXW
    {
        public int dwOSVersionInfoSize, dwMajorVersion, dwMinorVersion, dwBuildNumber, dwPlatformId;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string szCSDVersion;
        public ushort wServicePackMajor, wServicePackMinor, wSuiteMask;
        public byte wProductType, wReserved;
    }

    /// 真实的系统版本。
    ///
    /// `Environment.OSVersion` 在 .NET Framework 上受**应用兼容性清单**约束：exe 不带
    /// `<compatibility>` 声明就一律回报 6.2.9200（Windows 8）——本机实测正是这个数，
    /// 而这台机器是 Windows 10。我们用系统自带的 csc 编译、不挂清单，所以它在**每一台**
    /// 机器上都是错的。RtlGetVersion 是内核的答案，不经过兼容性垫片。
    /// 版本号在这里不是装饰：A13 那类「窗口类名随 Windows 版本变」的判断要靠它。
    static string OsVersion()
    {
        try
        {
            var v = new OSVERSIONINFOEXW();
            v.dwOSVersionInfoSize = Marshal.SizeOf(typeof(OSVERSIONINFOEXW));
            if (RtlGetVersion(ref v) == 0)
                return "Windows " + v.dwMajorVersion + "." + v.dwMinorVersion + " build " + v.dwBuildNumber;
        }
        catch { }
        return Environment.OSVersion.VersionString + " (unverified: RtlGetVersion unavailable)";
    }

    // ---------------------------------------------------------- 公共小工具
    internal static Dictionary<string, object> AppInfo(Process proc, bool frontmost)
    {
        var d = new Dictionary<string, object> { { "pid", proc.Id }, { "name", FriendlyName(proc) } };
        if (frontmost) d["frontmost"] = true;
        return d;
    }
    // 应用名要**人认得出**，而且要能被 app:"记事本" / app:"notepad" 两种写法找到。
    // ProductName 在系统自带应用上一律是 "Microsoft® Windows® Operating System"
    // （记事本、画图、资源管理器全都一样），拿它当名字等于把它们混成一个应用。
    // 所以取 FileDescription（"记事本"），它没有才退回进程名。
    static readonly Dictionary<int, string> NameCache = new Dictionary<int, string>();
    internal static string FriendlyName(Process proc)
    {
        lock (NameCache) { string c; if (NameCache.TryGetValue(proc.Id, out c)) return c; }
        string name = null;
        try
        {
            var vi = proc.MainModule.FileVersionInfo;
            var desc = vi.FileDescription;
            if (!string.IsNullOrEmpty(desc) && desc.Trim().Length > 0) name = desc.Trim();
            if (name == null)
            {
                var pn = vi.ProductName;
                // 系统自带应用共用的那个产品名毫无区分度，宁可用进程名
                if (!string.IsNullOrEmpty(pn) && pn.IndexOf("Operating System", StringComparison.OrdinalIgnoreCase) < 0)
                    name = pn.Trim();
            }
        }
        catch { }
        if (string.IsNullOrEmpty(name)) name = proc.ProcessName;
        lock (NameCache) { if (NameCache.Count > 512) NameCache.Clear(); NameCache[proc.Id] = name; }
        return name;
    }
    internal static bool IsFrontmost(int pid) { return Apps.ForegroundPid() == pid; }
    internal static List<object> Frame(Win32.RECT r) { return new List<object> { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top }; }

    internal static bool Truthy(Dictionary<string, object> p, string k) { object v; return p.TryGetValue(k, out v) && v is bool && (bool)v; }
    // 线上格式（JSON）按定义就是不变文化；机器的区域设置是显示层的事。
    // 用当前文化解析的话，德语/法语/葡语机器上 "0.5" 会被当成 **5**（点是千位分隔符）——
    // 滑块设成 5 而不是 0.5，坐标 1024.5 变成 10245，全程没有任何报错。
    internal static int IntOr(Dictionary<string, object> p, string k, int d) { object v; if (!p.TryGetValue(k, out v) || v == null) return d; try { return Convert.ToInt32(v, System.Globalization.CultureInfo.InvariantCulture); } catch { return d; } }
    internal static double DblOr(Dictionary<string, object> p, string k, double d) { object v; if (!p.TryGetValue(k, out v) || v == null) return d; try { return Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture); } catch { return d; } }
    internal static string StrOr(Dictionary<string, object> p, string k, string d) { object v; if (!p.TryGetValue(k, out v) || v == null) return d; return v as string ?? d; }

    /// JSON 数组统一入口。JavaScriptSerializer 把数组反序列化成 **ArrayList**
    /// 而不是 object[]，`as IEnumerable<object>` 会静默变 null——过滤器于是
    /// 悄悄失效，返回的东西看着像成功。这类静默失效比报错糟糕得多，所以只准从这里取。
    internal static List<object> ArrOr(Dictionary<string, object> p, string k)
    {
        object v;
        if (p == null || !p.TryGetValue(k, out v) || v == null) return null;
        var en = v as System.Collections.IEnumerable;
        if (en == null || v is string) return null;
        var res = new List<object>();
        foreach (var x in en) res.Add(x);
        return res;
    }

    // ---------------------------------------------------------------- apps
    static object CmdApps()
    {
        var seen = new HashSet<int>();
        var apps = new List<object>();
        foreach (var w in Apps.TopWindows(false))
        {
            if (w.Pid <= 0 || !seen.Add(w.Pid)) continue;
            Process proc; try { proc = Process.GetProcessById(w.Pid); } catch { continue; }
            apps.Add(AppInfo(proc, IsFrontmost(w.Pid)));
        }
        return new Dictionary<string, object> { { "apps", apps } };
    }

    // ---------------------------------------------------------------- windows
    static object CmdWindows(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        var fg = Win32.GetForegroundWindow();
        var list = new List<object>(); int i = 0, hidden = 0;
        foreach (var w in Apps.WindowsOf(proc.Id, true))
        {
            // 无标题且零面积的那些不是窗口，是应用的管道（输入法宿主、消息窗、
            // HintWnd…）。列出来只会让「第 3 个窗口」指向一个不存在的东西。
            bool real = w.Minimized || (w.Rect.Right - w.Rect.Left > 0 && w.Rect.Bottom - w.Rect.Top > 0);
            if (!real || (string.IsNullOrEmpty(w.Title) && !w.Visible)) { hidden++; continue; }
            var d = new Dictionary<string, object> { { "index", i++ } };
            if (!string.IsNullOrEmpty(w.Title)) d["title"] = w.Title;
            if (w.Minimized) d["minimized"] = true;
            if (w.HWnd == fg) d["focused"] = true;
            d["frame"] = Frame(w.Rect);
            d["id"] = w.HWnd.ToInt64();
            list.Add(d);
        }
        var res = new Dictionary<string, object> { { "app", AppInfo(proc, IsFrontmost(proc.Id)) }, { "windows", list } };
        if (hidden > 0) res["hiddenWindows"] = hidden;   // 过滤了多少，如实说
        return res;
    }

    // ---------------------------------------------------------------- overview
    static object CmdOverview(Dictionary<string, object> p)
    {
        bool otherSpaces = Truthy(p, "other_spaces");
        int maxPerApp = Math.Min(IntOr(p, "max_windows_per_app", 12), 200);
        var fg = Win32.GetForegroundWindow();
        int fgPid = Apps.ForegroundPid();

        var byPid = new Dictionary<int, List<Apps.WinInfo>>();
        foreach (var w in Apps.TopWindows(otherSpaces))
        {
            if (w.Cloaked && !otherSpaces) continue;
            if (string.IsNullOrEmpty(w.Title) && !w.Visible && !otherSpaces) continue;
            if (w.Pid <= 0) continue;
            if (!byPid.ContainsKey(w.Pid)) byPid[w.Pid] = new List<Apps.WinInfo>();
            byPid[w.Pid].Add(w);
        }

        var apps = new List<object>(); int winCount = 0;
        foreach (var kv in byPid.OrderByDescending(k => k.Key == fgPid).ThenByDescending(k => k.Value.Count))
        {
            Process proc; try { proc = Process.GetProcessById(kv.Key); } catch { continue; }
            var wlist = new List<object>(); int shown = 0;
            foreach (var w in kv.Value)
            {
                if (shown++ >= maxPerApp) break;
                var wd = new Dictionary<string, object> { { "frame", Frame(w.Rect) }, { "id", w.HWnd.ToInt64() } };
                if (!string.IsNullOrEmpty(w.Title)) wd["title"] = w.Title;
                if (w.Minimized) wd["minimized"] = true;
                if (w.HWnd == fg) wd["focused"] = true;
                if (w.Cloaked) wd["offScreen"] = true;
                wlist.Add(wd); winCount++;
            }
            var ad = new Dictionary<string, object> { { "pid", kv.Key }, { "name", FriendlyName(proc) }, { "windows", wlist } };
            if (kv.Key == fgPid) ad["frontmost"] = true;
            if (kv.Value.Count > maxPerApp) ad["moreWindows"] = kv.Value.Count - maxPerApp;
            apps.Add(ad);
        }

        var overlays = Overlays();
        return new Dictionary<string, object>
        {
            { "displays", DisplaysList() },
            { "apps", apps },
            { "overlays", overlays },
            { "stats", new Dictionary<string, object> { { "apps", apps.Count }, { "windows", winCount }, { "overlays", overlays.Count } } },
            { "frontmost", fgPid > 0 ? SafeAppInfo(fgPid) : null },
            { "notes", new List<object>() },
        };
    }

    static object SafeAppInfo(int pid) { try { return AppInfo(Process.GetProcessById(pid), true); } catch { return null; } }

    static List<object> DisplaysList()
    {
        var list = new List<object>(); int i = 0;
        foreach (var s in System.Windows.Forms.Screen.AllScreens)
        {
            var b = s.Bounds;
            var d = new Dictionary<string, object>
            {
                { "index", i++ }, { "name", s.DeviceName },
                { "frame", new List<object> { b.X, b.Y, b.Width, b.Height } }, { "scale", 1 },
            };
            if (s.Primary) d["main"] = true;
            list.Add(d);
        }
        return list;
    }

    // 浮层：菜单、弹出、通知、置顶浮窗——盖在目标窗口上是「点到别处」的头号原因。
    static List<object> Overlays()
    {
        var list = new List<object>();
        foreach (var w in Apps.TopWindows(false))
        {
            string kind = null;
            var cls = w.ClassName ?? "";
            long ex = Win32.GetWindowLongPtrW(w.HWnd, Win32.GWL_EXSTYLE);
            if (cls == "#32768") kind = "menu";
            else if (cls.Contains("Tooltip") || cls.Contains("Popup") || cls == "#32774") kind = "floating";
            else if (cls.StartsWith("Windows.UI.Core") || cls.Contains("ToastChildWindow")) kind = "notification";
            else if ((ex & Win32.WS_EX_TOPMOST) != 0 && string.IsNullOrEmpty(w.Title) && w.Visible) kind = "floating";
            if (kind == null) continue;
            Process proc = null; try { proc = Process.GetProcessById(w.Pid); } catch { }
            var d = new Dictionary<string, object>
            {
                { "kind", kind }, { "app", proc != null ? FriendlyName(proc) : "" }, { "pid", w.Pid }, { "frame", Frame(w.Rect) },
            };
            if (!string.IsNullOrEmpty(w.Title)) d["title"] = w.Title;
            list.Add(d);
        }
        return list;
    }

    // ---------------------------------------------------------------- activate/open/quit
    static object CmdActivate(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        // 挑「用户看得见的那扇」：退化的辅助窗口已由 RealWindows 挡掉，剩下的按面积取，
        // 面积最大的那扇最像主窗口。拿枚举顺序的第一个是错的——见 RealWindows 的注释。
        var wins = Tree.RealWindows(proc.Id);
        var pool = wins.Where(w => !w.Minimized).ToList();
        if (pool.Count == 0) pool = wins;
        if (pool.Count == 0)
            throw new HelperError("no_windows: " + FriendlyName(proc) + " has no window to bring forward" + Tree.EnvSnapshot());
        var target = pool.OrderByDescending(w => (long)(w.Rect.Right - w.Rect.Left) * (w.Rect.Bottom - w.Rect.Top)).First();
        if (Win32.IsIconic(target.HWnd)) Win32.ShowWindow(target.HWnd, Win32.SW_RESTORE);
        Act.ForceForeground(target.HWnd);   // 后台进程直接 SetForegroundWindow 会被系统拒绝
        Thread.Sleep(120);
        // 抢没抢到，**实测一遍再报**。Windows 的前台锁会拒绝这次请求（只闪一下任务栏），
        // 那时候回一句 activated 就是在骗人——调用方据此去走需要窗口可见的那条路，
        // 而窗口根本没上来。
        var fgNow = Win32.GetForegroundWindow();
        var d = new Dictionary<string, object> { { "activated", FriendlyName(proc) }, { "window", target.HWnd.ToInt64() } };
        if (fgNow != target.HWnd)
        {
            d["frontmost"] = false;
            d["note"] = "the system refused to bring this window forward (Windows foreground lock); it may only have flashed in the taskbar";
        }
        else d["frontmost"] = true;
        return d;
    }

    static object CmdOpen(Dictionary<string, object> p)
    {
        var app = StrOr(p, "app", null);
        if (string.IsNullOrEmpty(app)) throw new HelperError("open needs `app` (a name, path, or aumid)");
        try
        {
            string how; var existing = Apps.Resolve(new Dictionary<string, object> { { "app", app } }, out how);
            if (Truthy(p, "activate")) CmdActivate(new Dictionary<string, object> { { "pid", existing.Id } });
            return new Dictionary<string, object> { { "app", AppInfo(existing, IsFrontmost(existing.Id)) }, { "alreadyRunning", true } };
        }
        catch (Apps.AppNotFound) { }
        Process started;
        try { started = Process.Start(new ProcessStartInfo(app) { UseShellExecute = true }); }
        catch (Exception e) { throw new HelperError("open failed: " + e.Message); }
        var deadline = DateTime.UtcNow.AddSeconds(10);
        int pid = started != null ? started.Id : 0;
        while (DateTime.UtcNow < deadline)
        {
            try
            {
                string how; var proc = Apps.Resolve(new Dictionary<string, object> { { "app", app } }, out how);
                return new Dictionary<string, object> { { "app", AppInfo(proc, IsFrontmost(proc.Id)) }, { "alreadyRunning", false } };
            }
            catch (Apps.AppNotFound) { Thread.Sleep(150); }
        }
        return new Dictionary<string, object> { { "app", new Dictionary<string, object> { { "pid", pid }, { "name", app } } }, { "alreadyRunning", false } };
    }

    static object CmdQuit(Dictionary<string, object> p)
    {
        if (!p.ContainsKey("app") && !p.ContainsKey("pid"))
            throw new HelperError("refusing to quit the frontmost app implicitly; name it with app or pid");
        // 危险确认闸：quit 属不可逆
        string how; var proc = Apps.Resolve(p, out how);
        Guard.Confirm("quit", FriendlyName(proc), proc.Id);
        var info = AppInfo(proc, IsFrontmost(proc.Id));
        bool requested = false;
        foreach (var w in Apps.WindowsOf(proc.Id, true))
        { Win32.PostMessageW(w.HWnd, Win32.WM_CLOSE, IntPtr.Zero, IntPtr.Zero); requested = true; }
        if (!requested) { try { proc.CloseMainWindow(); requested = true; } catch { } }
        return new Dictionary<string, object> { { "requested", requested }, { "app", info } };
    }

    static object CmdScript(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        var op = StrOr(p, "op", "run");
        if (op == "capabilities")
            return new Dictionary<string, object> {
                { "app", FriendlyName(proc) }, { "scriptable", false },
                { "note", "not_scriptable: Windows has no general per-app scripting bridge equivalent to Apple Events" } };
        throw new HelperError("not_scriptable: " + FriendlyName(proc) +
            " — Windows has no general Apple-Events-equivalent scripting bridge; use query/do/pointer");
    }

    static object CmdLog(Dictionary<string, object> p)
    {
        string how; var proc = Apps.Resolve(p, out how);
        int seconds = Math.Min(Math.Max(IntOr(p, "seconds", 30), 1), 300);
        int lines = Math.Min(Math.Max(IntOr(p, "lines", 50), 1), 500);
        var got = new List<object>(); string note;
        try
        {
            var since = DateTime.Now.AddSeconds(-seconds);
            using (var log = new EventLog("Application"))
            {
                for (int i = log.Entries.Count - 1; i >= 0 && got.Count < lines; i--)
                {
                    var e = log.Entries[i];
                    if (e.TimeGenerated < since) break;
                    got.Add(string.Format("[{0}] {1}: {2}", e.TimeGenerated.ToString("HH:mm:ss"), e.Source, (e.Message ?? "").Split('\n')[0]));
                }
            }
            note = "Windows Application event log filtered by time; per-process stdout/stderr is not captured (weaker than macOS unified log)";
        }
        catch (Exception e) { note = "event log unavailable: " + e.Message; }
        got.Reverse();
        return new Dictionary<string, object> { { "app", FriendlyName(proc) }, { "pid", proc.Id }, { "seconds", seconds }, { "lines", got }, { "note", note } };
    }
}
