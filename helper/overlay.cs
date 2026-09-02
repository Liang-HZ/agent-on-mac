// 托管遮罩 + 接管按钮 + 键盘拦截。
//
// 遮罩是一层**盖在目标窗口上的分层窗口**：挡住用户的点击（点在遮罩上，不会穿到
// 应用），画一圈走马灯让人一眼看见「agent 正在开这个」，角上一颗「接管」按钮。
// agent 自己的操作走 PostMessage 直投目标窗口队列——**根本不经过遮罩**，所以
// 挡用户和放行 agent 是天然分开的两条路，不是靠判断谁是谁。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

class Overlay
{
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    const uint SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40, SWP_NOSIZE = 0x1, SWP_NOMOVE = 0x2;
    const uint GW_HWNDPREV = 3;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    static readonly IntPtr HWND_TOP = IntPtr.Zero;

    /// 把两层遮罩排到**目标窗口正上方**。
    ///
    /// SetWindowPos 的 hWndInsertAfter 是「谁排在我前面（上面）」，所以直接传目标
    /// 句柄会把遮罩压到目标**底下**——看着窗口都在，实际一点用没有。要盖住目标，
    /// 得插到「目标正上方那个窗口」的后面；目标已经在最上就用 HWND_TOP。
    /// 跳过我们自己的两层，否则每帧都会把自己往下推。
    void StackAbove(IntPtr target)
    {
        var above = GetWindow(target, GW_HWNDPREV);
        int guard = 0;
        while (above != IntPtr.Zero && guard++ < 8 &&
               (above == _scrim.Handle || above == _chip.Handle || (_hint != null && !_hint.IsDisposed && above == _hint.Handle)))
            above = GetWindow(above, GW_HWNDPREV);
        var insertAfter = above != IntPtr.Zero ? above : HWND_TOP;
        // 先 scrim 后 chip，两个都插在同一位置：后插的那个落在前一个之上
        SetWindowPos(_scrim.Handle, insertAfter, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        SetWindowPos(_chip.Handle, insertAfter, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    // 两层，和 mac 侧的 scrim + chip 同构：
    //   _scrim 盖满整个窗口，半透明，**实体**——用户的点击落在它身上，到不了应用
    //   _chip  只占边框环 + 标签 + 按钮（靠 Region 抠出来），不透明，画得清楚
    // 早先版本用 TransparencyKey 做中间的透明，那是**点击穿透**的：看起来挡住了，
    // 实际上用户照样能点到应用——「看着像挡住了」比没挡更糟。
    Form _scrim, _chip, _hint;
    Thread _thread;
    int _pid;
    string _name, _doing = "", _mode = "agent";
    volatile bool _closing;
    int _dash;
    internal volatile bool ButtonVisible;
    const int Ring = 4, BarH = 30;

    internal static Overlay Show(int pid, string name, Action onToggle)
    {
        var ov = new Overlay { _pid = pid, _name = name };
        var ready = new ManualResetEventSlim(false);
        ov._thread = new Thread(delegate () { ov.Run(onToggle, ready); });
        ov._thread.SetApartmentState(ApartmentState.STA);
        ov._thread.IsBackground = true;   // helper 一死，遮罩随之消失
        ov._thread.Start();
        ready.Wait(3000);
        return ov;
    }

    void Run(Action onToggle, ManualResetEventSlim ready)
    {
        try
        {
            // ---- 遮罩层：实体，用户点它点不到应用 ----
            _scrim = new Form
            {
                FormBorderStyle = FormBorderStyle.None,
                StartPosition = FormStartPosition.Manual,
                ShowInTaskbar = false,
                TopMost = false,   // z 序每帧显式排在目标窗口之上，见 Track()
                BackColor = Color.FromArgb(124, 58, 237),
                Opacity = 0.10,          // 淡淡一层紫，看得见底下的应用，但**实体**
            };
            _scrim.MouseDown += delegate { Custody.NoteUserBlocked(_pid); };
            _scrim.Click += delegate { Custody.NoteUserBlocked(_pid); };

            // ---- 角标层：边框环 + 标签 + 按钮，不透明，Region 抠掉中间 ----
            _chip = new Form
            {
                FormBorderStyle = FormBorderStyle.None,
                StartPosition = FormStartPosition.Manual,
                ShowInTaskbar = false,
                TopMost = false,   // z 序每帧显式排在目标窗口之上，见 Track()
                BackColor = Color.White,
            };
            var btn = new Button
            {
                Text = "接管", Width = 64, Height = 24, FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(124, 58, 237), ForeColor = Color.White, TabStop = false,
            };
            btn.FlatAppearance.BorderSize = 0;
            btn.Click += delegate
            {
                onToggle();
                btn.Text = _mode == "agent" ? "接管" : "交还";
                btn.BackColor = _mode == "agent" ? Color.FromArgb(124, 58, 237) : Color.FromArgb(22, 163, 74);
            };
            _chip.Controls.Add(btn);
            _chip.Paint += delegate (object s, PaintEventArgs e)
            {
                var g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                var col = _mode == "agent" ? Color.FromArgb(124, 58, 237) : Color.FromArgb(22, 163, 74);
                using (var bg = new SolidBrush(col))
                    g.FillRectangle(bg, 0, 0, _chip.Width, BarH);        // 顶栏
                using (var pen = new Pen(col, Ring))                      // 走马灯边框
                {
                    pen.DashStyle = DashStyle.Dash;
                    pen.DashOffset = _dash;
                    g.DrawRectangle(pen, Ring / 2, Ring / 2, _chip.Width - Ring, _chip.Height - Ring);
                }
                var label = (_mode == "agent" ? "agent 正在操作 " : "你已接管 ") + _name +
                            (_doing.Length > 0 ? " · " + _doing : "");
                using (var br = new SolidBrush(Color.White))
                    g.DrawString(label, SystemFonts.DefaultFont, br, 10, 8);
            };

            var timer = new System.Windows.Forms.Timer { Interval = 120 };
            timer.Tick += delegate
            {
                if (_closing) { timer.Stop(); try { _chip.Close(); } catch { } _scrim.Close(); return; }
                _dash = (_dash + 2) % 24;
                Track();
                _chip.Invalidate();
            };
            timer.Start();
            Track();
            ready.Set();
            Application.Run(_scrim);
        }
        catch { ready.Set(); }
    }

    /// 角标层只占「顶栏 + 四边框环」，中间抠空——抠掉的部分点击落到下面的遮罩上
    /// （遮罩是实体，照样挡住），于是按钮点得到、边框看得见、用户还是进不去应用。
    static Region ChipRegion(int w, int h)
    {
        var r = new Region(new Rectangle(0, 0, w, h));
        r.Exclude(new Rectangle(Ring, BarH, Math.Max(w - Ring * 2, 0), Math.Max(h - BarH - Ring, 0)));
        return r;
    }

    /// 跟着目标窗口走：位置、大小、可见性。窗口没了/最小化了就自己隐藏——
    /// 「看不见接管按钮就不拦键盘」这条规则的另一半在 ShouldBlockKeysFor 里。
    void Track()
    {
        try
        {
            var wins = Apps.WindowsOf(_pid, false).Where(w => !w.Minimized && w.Visible).ToList();
            if (wins.Count == 0) { Hide(); return; }
            var fg = Win32.GetForegroundWindow();
            var w0 = wins.FirstOrDefault(w => w.HWnd == fg) ?? wins[0];
            var r = w0.Rect;
            int cw = r.Right - r.Left, ch = r.Bottom - r.Top;
            if (cw <= 0 || ch <= 0) { Hide(); return; }
            if (_scrim.Left != r.Left || _scrim.Top != r.Top || _scrim.Width != cw || _scrim.Height != ch)
            {
                _scrim.SetBounds(r.Left, r.Top, cw, ch);
                _chip.SetBounds(r.Left, r.Top, cw, ch);
                var old = _chip.Region;
                _chip.Region = ChipRegion(cw, ch);
                if (old != null) old.Dispose();
            }
            foreach (Control c in _chip.Controls) c.Location = new Point(cw - c.Width - 12, (BarH - c.Height) / 2);
            if (!_scrim.Visible) _scrim.Show();
            if (!_chip.Visible) _chip.Show();
            // 排在**目标窗口正上方**，而不是全局置顶。全局置顶会让「agent 正在操作
            // 记事本」这圈边框画到压在记事本上面的别人窗口上——看起来像 agent 在开
            // 那个应用，是彻头彻尾的误导。压在目标上面的窗口本来就该继续压着。
            StackAbove(w0.HWnd);
            ButtonVisible = true;
        }
        catch { ButtonVisible = false; }
    }

    void Hide()
    {
        try { if (_chip != null && _chip.Visible) _chip.Hide(); } catch { }
        try { if (_scrim != null && _scrim.Visible) _scrim.Hide(); } catch { }
        ButtonVisible = false;   // 看不见「接管」按钮就不拦键盘——不 show 出口就不锁门
    }

    internal void SetDoing(string doing) { _doing = doing ?? ""; }
    internal void SetMode(string mode)
    {
        _mode = mode;
        try
        {
            if (_chip != null && _chip.IsHandleCreated)
                _chip.BeginInvoke((Action)delegate
                {
                    foreach (Control c in _chip.Controls)
                    {
                        var b = c as Button;
                        if (b == null) continue;
                        b.Text = mode == "agent" ? "接管" : "交还";
                        b.BackColor = mode == "agent" ? Color.FromArgb(124, 58, 237) : Color.FromArgb(22, 163, 74);
                    }
                    // 用户接管期间遮罩必须让开——不然「拿回控制权」拿到的是一层挡板
                    _scrim.Visible = mode == "agent";
                });
        }
        catch { }
    }

    /// 挡住之后要说话：指向那颗「接管」按钮，两秒内只说一次。
    internal void FlashHint()
    {
        try
        {
            if (_chip == null || !_chip.IsHandleCreated) return;
            _chip.BeginInvoke((Action)delegate
            {
                if (_hint != null && !_hint.IsDisposed) return;
                _hint = new Form
                {
                    FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false, TopMost = true,
                    StartPosition = FormStartPosition.Manual, BackColor = Color.FromArgb(30, 30, 32),
                    Width = 300, Height = 44, Opacity = 0.95,
                };
                _hint.Controls.Add(new Label
                {
                    Text = "agent 正在开这个窗口 —— 按右上角「接管」拿回来",
                    ForeColor = Color.White, Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
                });
                _hint.Location = new Point(_chip.Left + (_chip.Width - _hint.Width) / 2, _chip.Top + BarH + 12);
                _hint.Show();
                SetWindowPos(_hint.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
                var t = new System.Windows.Forms.Timer { Interval = 2600 };
                t.Tick += delegate { t.Stop(); t.Dispose(); if (_hint != null && !_hint.IsDisposed) { _hint.Close(); _hint = null; } };
                t.Start();
            });
        }
        catch { }
    }

    internal void Close()
    {
        _closing = true;
        ButtonVisible = false;
        try
        {
            if (_scrim != null && _scrim.IsHandleCreated)
                _scrim.BeginInvoke((Action)delegate
                {
                    try { if (_hint != null && !_hint.IsDisposed) _hint.Close(); } catch { }
                    try { if (_chip != null && !_chip.IsDisposed) _chip.Close(); } catch { }
                    _scrim.Close();
                });
        }
        catch { }
    }
}

// ---------------------------------------------------------------- 键盘拦截
//
// WH_KEYBOARD_LL 低级钩子。三条硬规则：
//   1. **agent 自己注入的放行**——我们的按键走 PostMessage 根本不过这个钩子，
//      SendInput 那条则带 AGENT_MARK 标记，按 dwExtraInfo 识别。
//   2. **逃生键永远放行**：Esc、Alt+Tab、Ctrl+Esc、Win 键（Ctrl+Alt+Del 由系统直通）。
//   3. **helper 卡死时松手，不是攥紧**：钩子读的是主线程定期刷新的快照，
//      超过 2 秒没更新就自动停止拦截——拦人输入是「还活着的进程」才有的权力。
static class KeyBlock
{
    delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookExW(int idHook, HookProc lpfn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int code, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandleW(string name);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);

    [StructLayout(LayoutKind.Sequential)]
    struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr dwExtraInfo; }

    const int WH_KEYBOARD_LL = 13;
    const uint LLKHF_INJECTED = 0x10;
    const int VK_ESCAPE = 0x1B, VK_TAB = 0x09, VK_LWIN = 0x5B, VK_RWIN = 0x5C, VK_MENU = 0x12, VK_CONTROL = 0x11;

    static IntPtr _hook = IntPtr.Zero;
    static Thread _thread;
    static HookProc _proc;   // 必须持有引用，否则被 GC 回收后钩子就是野指针
    static volatile bool _run;
    internal static volatile bool Active;

    // 主线程定期刷新的快照：钩子只读它，不去调可能阻塞的东西。
    static volatile int _blockPid = 0;
    static DateTime _stamp = DateTime.MinValue;
    static readonly object SLock = new object();
    static Thread _refresher;

    internal static void Enable()
    {
        if (_run) return;
        _run = true;
        _refresher = new Thread(delegate ()
        {
            while (_run)
            {
                try
                {
                    // 用**解析后**的 pid：UWP/WinUI 的顶层窗口属于 ApplicationFrameHost，
                    // 而 Custody.Holds 是按真正的应用 pid 记的。拿窗口宿主的 pid 去查，
                    // 计算器/设置/照片这类应用**永远查不中**——遮罩画着、lock 回报
                    // keyboard:true，用户的按键却照样落进去。
                    int pid = Apps.ForegroundPid();
                    // 只在**被托管的应用位于前台**时拦——不到前台，用户敲的本来就不是它
                    int block = Custody.ShouldBlockKeysFor(pid) ? pid : 0;
                    lock (SLock) { _blockPid = block; _stamp = DateTime.UtcNow; }
                }
                catch { lock (SLock) { _blockPid = 0; _stamp = DateTime.UtcNow; } }
                Thread.Sleep(150);
            }
        });
        _refresher.IsBackground = true;
        _refresher.Start();

        var ready = new ManualResetEventSlim(false);
        _thread = new Thread(delegate ()
        {
            _proc = Callback;
            _hook = SetWindowsHookExW(WH_KEYBOARD_LL, _proc, GetModuleHandleW(null), 0);
            Active = _hook != IntPtr.Zero;
            ready.Set();
            if (_hook == IntPtr.Zero) return;
            Application.Run();   // 低级钩子需要消息循环
            UnhookWindowsHookEx(_hook);
            _hook = IntPtr.Zero;
            Active = false;
        });
        _thread.SetApartmentState(ApartmentState.STA);
        _thread.IsBackground = true;   // 进程一死，拦截立刻全部失效
        _thread.Start();
        ready.Wait(2000);
        if (!Active) { _run = false; throw new Exception("could not install the low-level keyboard hook"); }
    }

    internal static void Disable()
    {
        _run = false;
        Active = false;
        try { if (_thread != null && _thread.IsAlive) Application.ExitThread(); } catch { }
        try { if (_hook != IntPtr.Zero) { UnhookWindowsHookEx(_hook); _hook = IntPtr.Zero; } } catch { }
    }

    static IntPtr Callback(int code, IntPtr wParam, IntPtr lParam)
    {
        if (code < 0) return CallNextHookEx(_hook, code, wParam, lParam);
        try
        {
            var info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));

            // 1. agent 自己注入的放行 —— 只认**我们自己的签名**，不认「是不是注入的」。
            //
            // 原来这里还认 LLKHF_INJECTED，那等于把闸门大开：SendInput 产生的事件**一律**
            // 带这个标志，所以任何一个自动化工具（乃至一段十行的脚本）敲进来的键都会被
            // 当成「agent 自己的」放过去，托管期间「挡住用户的键盘」根本不成立。
            // dwExtraInfo 上的 AGENT_MARK 是我们自己盖的章（见 input.cs / pointer.cs），
            // 别人盖不出来，用它才是精确的。
            // 顺带这也让测试够得着真实路径：Windows 上没有任何用户态办法造出「非注入」
            // 的按键，hidkey 扮演用户时必然带 INJECTED——按旧规则它永远被放行，
            // 那条受控对照就只能自欺欺人地过。
            if (info.dwExtraInfo == Input.AGENT_MARK)
                return CallNextHookEx(_hook, code, wParam, lParam);

            // 2. 逃生键永远放行
            int vk = (int)info.vkCode;
            bool alt = (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
            bool ctrl = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0;
            if (vk == VK_ESCAPE || vk == VK_LWIN || vk == VK_RWIN) return CallNextHookEx(_hook, code, wParam, lParam);
            if (alt && vk == VK_TAB) return CallNextHookEx(_hook, code, wParam, lParam);
            if (ctrl && vk == VK_ESCAPE) return CallNextHookEx(_hook, code, wParam, lParam);

            // 3. 快照过期（helper 卡住/转菊花）就松手
            int blockPid; DateTime stamp;
            lock (SLock) { blockPid = _blockPid; stamp = _stamp; }
            if (blockPid == 0 || (DateTime.UtcNow - stamp).TotalSeconds > 2)
                return CallNextHookEx(_hook, code, wParam, lParam);

            Custody.NoteUserBlocked(blockPid);
            return new IntPtr(1);   // 吞掉
        }
        catch { return CallNextHookEx(_hook, code, wParam, lParam); }
    }
}
