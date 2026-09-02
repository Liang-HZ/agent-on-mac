// 确认面板：**不抢焦点、没有默认按钮**。
//
// 一个抢走焦点的确认框会把你正在打的下一个回车吃掉，替你批准一次删除——那是不可逆
// 操作最坏的失败方式。代价是它可能被忽略，所以有 60 秒超时且超时＝拒绝。
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Prompt
{
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    const uint SWP_NOMOVE = 0x2, SWP_NOSIZE = 0x1, SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr mon, int type, out uint x, out uint y);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Win32.POINT p, uint flags);
    const uint MONITOR_DEFAULTTONEAREST = 2;

    /// 面板该弹在**哪块屏**上：用户的注意力在哪儿，它就该在哪儿。
    ///
    /// 原来钉死在 Screen.PrimaryScreen 上。多显示器的人在副屏上干活时，一次删除确认
    /// 会弹到另一块屏上——而这个面板**故意不抢焦点**（抢焦点会把用户正在打的回车
    /// 吃掉，替他批准一次删除）。不抢焦点的代价本来就是「可能被忽略」，再把它放到
    /// 用户没看的那块屏上，等于让 60 秒超时静默地替他做决定。
    static Rectangle PanelScreen(IntPtr anchor)
    {
        try
        {
            if (anchor != IntPtr.Zero && Win32.IsWindow(anchor)) return Screen.FromHandle(anchor).WorkingArea;
            var fg = Win32.GetForegroundWindow();
            if (fg != IntPtr.Zero) return Screen.FromHandle(fg).WorkingArea;
            Win32.POINT c;
            if (Win32.GetCursorPos(out c)) return Screen.FromPoint(new Point(c.X, c.Y)).WorkingArea;
        }
        catch { }
        return Screen.PrimaryScreen.WorkingArea;   // 兜底，不是首选
    }

    /// 那块屏的实际缩放。**探测，不假定**——helper 声明了 per-monitor DPI 感知，
    /// 所以 WinForms 拿到的是物理像素；再按 96 DPI 摆控件，4K 上就是一个小到看不清
    /// 的面板。每块屏的 DPI 还可能不一样（混合 DPI 的多显示器很常见），
    /// 所以按**面板将要落在的那块屏**问，而不是主屏。
    static double ScaleOf(Rectangle screen)
    {
        try
        {
            var p = new Win32.POINT { X = screen.Left + screen.Width / 2, Y = screen.Top + screen.Height / 2 };
            var mon = MonitorFromPoint(p, MONITOR_DEFAULTTONEAREST);
            uint dx, dy;
            if (mon != IntPtr.Zero && GetDpiForMonitor(mon, 0 /*MDT_EFFECTIVE_DPI*/, out dx, out dy) == 0 && dx > 0)
                return dx / 96.0;
        }
        catch { }   // shcore 是 Win8.1+；老系统落到下面
        try { using (var g = Graphics.FromHwnd(IntPtr.Zero)) if (g.DpiX > 0) return g.DpiX / 96.0; } catch { }
        return 1.0;
    }

    static int TimeoutMs()
    {
        var s = Environment.GetEnvironmentVariable("AGENT_ON_MAC_CONFIRM_TIMEOUT_MS");
        int v; if (!int.TryParse(s, out v) || v <= 0) v = 60000;
        return Math.Min(Math.Max(v, 1000), 300000);
    }

    /// 返回按钮下标（0 起），超时返回 -1。调用线程阻塞（与 mac 侧一致：
    /// 确认期间整条管道挡住，server 的超时预算比这里长）。
    internal static int Ask(string title, string detail, string[] buttons)
    {
        return Ask(title, detail, buttons, IntPtr.Zero);
    }

    /// anchor：正在被操作的那扇窗。给了就把面板摆到它所在那块屏上——
    /// 「要确认的事发生在哪儿，问句就出现在哪儿」。
    internal static int Ask(string title, string detail, string[] buttons, IntPtr anchor)
    {
        int result = 0;   // 缺省＝第一个按钮＝拒绝
        bool answered = false;
        var done = new ManualResetEventSlim(false);

        var th = new Thread(delegate ()
        {
            Form f = null;
            System.Windows.Forms.Timer timer = null;
            try
            {
                // 版面按「设计尺寸 × 这块屏的实际缩放」算出来，不写死像素。
                var scr = PanelScreen(anchor);
                double s = ScaleOf(scr);
                Func<int, int> S = delegate (int v) { return (int)Math.Round(v * s); };

                f = new Form
                {
                    Text = "agent-on-mac",
                    FormBorderStyle = FormBorderStyle.FixedToolWindow,
                    StartPosition = FormStartPosition.Manual,
                    TopMost = true,
                    ShowInTaskbar = false,
                    Width = S(460),
                    Height = S(190),
                    // 不激活：面板不抢焦点，用户正在打的字不会被它吃掉
                    ControlBox = false,
                };
                f.Location = new Point(scr.Right - f.Width - S(24), scr.Top + S(24));

                var lblTitle = new Label { Text = title, Left = S(16), Top = S(14), Width = S(420), Height = S(40), Font = new Font(SystemFonts.MessageBoxFont.FontFamily, (float)(10.5 * s), FontStyle.Bold) };
                var lblDetail = new Label { Text = detail, Left = S(16), Top = S(58), Width = S(420), Height = S(40), ForeColor = Color.DimGray, Font = new Font(SystemFonts.MessageBoxFont.FontFamily, (float)(SystemFonts.MessageBoxFont.SizeInPoints * s)) };
                f.Controls.Add(lblTitle); f.Controls.Add(lblDetail);

                int bx = S(16);
                for (int i = 0; i < buttons.Length; i++)
                {
                    int idx = i;
                    // 按钮宽度跟着字走：中文三个字和英文 "Allow once" 差得远，
                    // 按固定像素给会把字截掉——量出来的才算数。
                    int wNeeded;
                    using (var g = Graphics.FromHwnd(IntPtr.Zero))
                        wNeeded = (int)Math.Ceiling(g.MeasureString(buttons[i], SystemFonts.MessageBoxFont).Width * s) + S(28);
                    var b = new Button { Text = buttons[i], Left = bx, Top = S(108), Width = Math.Max(S(84), wNeeded), Height = S(30),
                                         Font = new Font(SystemFonts.MessageBoxFont.FontFamily, (float)(SystemFonts.MessageBoxFont.SizeInPoints * s)) };
                    b.Click += delegate { result = idx; answered = true; f.Close(); };
                    bx += b.Width + S(8);
                    f.Controls.Add(b);
                }
                // 没有 AcceptButton / CancelButton：**没有默认按钮**，回车不能替人批准

                timer = new System.Windows.Forms.Timer { Interval = TimeoutMs() };
                timer.Tick += delegate { result = -1; answered = true; f.Close(); };
                timer.Start();

                f.Shown += delegate
                {
                    // 置顶但不激活
                    SetWindowPos(f.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
                };
                Application.Run(f);
            }
            catch
            {
                // 面板起不来就按拒绝——不能因为画不出窗口而放行不可逆操作
                if (!answered) result = 0;
            }
            finally
            {
                if (timer != null) timer.Dispose();
                if (f != null) f.Dispose();
                done.Set();
            }
        });
        th.SetApartmentState(ApartmentState.STA);
        th.IsBackground = true;
        th.Start();
        // +5s 兜底：面板线程万一卡住，也不能把整条管道永远挡住
        if (!done.Wait(TimeoutMs() + 5000)) return -1;
        return result;
    }
}
