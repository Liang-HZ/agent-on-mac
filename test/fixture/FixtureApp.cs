// 受控被试应用：每类控件 × 每种操作，而且**它自己说它收到了什么**。
//
// 为什么不能拿记事本凑合：真实应用只能回答「界面变了没有」，回答不了
// 「这一下到底有没有到达那个控件」。断言写成「调用没报错」是证明不了事情的——
// 一次打偏的点击、一次被丢掉的按键，看起来都跟成功一样。
//
// 所以这个 fixture 把收到的每一件事都写成一行 JSON 追加到 --log 指定的文件里：
//   {"ev":"click","ctl":"btn-plain","n":1}
//   {"ev":"key","ctl":"edit-plain","key":"A","ctrl":true}
//   {"ev":"text","ctl":"edit-plain","len":7}
// 测试读这个文件，就能断言「按钮真的被按了一次，不是零次也不是两次」。
//
// 还刻意提供了几样真实应用给不了的处境：
//   --canvas       一块自绘区域：有面积、无子元素、UIA 看不见内部（读出来必须是
//                  opaque，而不是「空」——这两件事这套 API 分不出来，所以不许假装）
//   --wedge <ms>   收到指令后把 UI 线程钉死这么久：验「helper 卡住时拦截该松手」
//   --slow <ms>    每次响应前先睡一会儿：验读取超时预算与 until 等待
//   --title        窗口标题，多实例并跑时按标题寻址
//   --accessory    不进任务栏、不抢前台（默认就是）——测试不该抢你的电脑
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Fixture
{
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    const uint SWP_NOMOVE = 0x2, SWP_NOSIZE = 0x1, SWP_NOACTIVATE = 0x10, SWP_SHOWWINDOW = 0x40;
    static readonly IntPtr HWND_BOTTOM = new IntPtr(1);

    static string _log;
    static readonly object LogLock = new object();

    /// 每件收到的事都追加一行 JSON。手写序列化：fixture 不该有依赖。
    static void Ev(string ev, string ctl, params object[] kv)
    {
        if (_log == null) return;
        var sb = new StringBuilder();
        sb.Append("{\"ev\":").Append(Str(ev)).Append(",\"ctl\":").Append(Str(ctl));
        for (int i = 0; i + 1 < kv.Length; i += 2)
        {
            sb.Append(',').Append(Str(Convert.ToString(kv[i]))).Append(':');
            var v = kv[i + 1];
            if (v is bool) sb.Append(((bool)v) ? "true" : "false");
            else if (v is int || v is long || v is double) sb.Append(Convert.ToString(v, CultureInfo.InvariantCulture));
            else sb.Append(Str(Convert.ToString(v)));
        }
        sb.Append('}');
        lock (LogLock) { try { File.AppendAllText(_log, sb.ToString() + "\n", new UTF8Encoding(false)); } catch { } }
    }
    static string Str(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (var ch in s ?? "")
        {
            if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
            else if (ch < 0x20) sb.Append("\\u").Append(((int)ch).ToString("x4"));
            else sb.Append(ch);
        }
        return sb.Append('"').ToString();
    }

    class Canvas : Control
    {
        // 有面积、有内容、对 UI Automation 完全不透明——就是 web view / 游戏画布
        // 那一类东西。read_window 必须把它报成 opaqueRegions，而不是当作「这里是空的」。
        public Canvas() { SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true); }
        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            using (var b = new LinearGradientBrush(ClientRectangle, Color.FromArgb(40, 40, 60), Color.FromArgb(90, 60, 120), 30f))
                g.FillRectangle(b, ClientRectangle);
            using (var w = new SolidBrush(Color.White))
                g.DrawString("canvas: drawn pixels, no accessibility children", Font, w, 12, 12);
        }
        protected override void OnMouseDown(MouseEventArgs e) { Ev("click", "canvas", "x", e.X, "y", e.Y, "button", e.Button.ToString()); base.OnMouseDown(e); }
    }

    // 和 helper / hidkey 同一个坐标空间：不声明的话窗口会被 DPI 虚拟化，
    // 控件的物理位置与它自己以为的位置对不上，几何断言就会莫名其妙地飘。
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] argv)
    {
        try { SetProcessDPIAware(); } catch { } // WinForms 用系统级即可，逐显示器档在 4.8 上有布局坑

        string title = "aom-fixture";
        bool canvas = false, taskbar = false;
        int slow = 0;
        for (int i = 0; i < argv.Length; i++)
        {
            switch (argv[i])
            {
                case "--log": if (i + 1 < argv.Length) _log = argv[++i]; break;
                case "--title": if (i + 1 < argv.Length) title = argv[++i]; break;
                case "--canvas": canvas = true; break;
                case "--taskbar": taskbar = true; break;
                case "--slow": if (i + 1 < argv.Length) int.TryParse(argv[++i], out slow); break;
            }
        }
        Application.EnableVisualStyles();

        var f = new Form
        {
            Text = title,
            Width = 620, Height = 560,
            StartPosition = FormStartPosition.Manual,
            Location = new Point(60, 60),
            // 默认不进任务栏、不抢前台：测试跑起来不该占用你的电脑
            ShowInTaskbar = taskbar,
        };

        int y = 12;
        Action<Control> add = (c) => { c.Left = 16; c.Top = y; f.Controls.Add(c); y += c.Height + 10; };

        var btn = new Button { Text = "Plain Button", Width = 160, Height = 30, Name = "btn-plain", AccessibleName = "btn-plain" };
        int clicks = 0;
        btn.Click += delegate { Ev("click", "btn-plain", "n", ++clicks); };
        add(btn);

        var chk = new CheckBox { Text = "A Checkbox", Width = 200, Height = 26, Name = "chk", AccessibleName = "chk" };
        chk.CheckedChanged += delegate { Ev("toggle", "chk", "checked", chk.Checked); };
        add(chk);

        var edit = new TextBox { Width = 320, Height = 26, Name = "edit-plain", AccessibleName = "edit-plain" };
        edit.TextChanged += delegate { Ev("text", "edit-plain", "len", edit.Text.Length); };
        edit.KeyDown += delegate (object s, KeyEventArgs e) {
            Ev("key", "edit-plain", "key", e.KeyCode.ToString(), "ctrl", e.Control, "shift", e.Shift, "alt", e.Alt);
        };
        add(edit);

        // 密码框：UIA 不应把内容读出来（读得出来就是把密码交给了 agent）
        var pwd = new TextBox { Width = 320, Height = 26, UseSystemPasswordChar = true, Name = "edit-password", AccessibleName = "edit-password" };
        add(pwd);

        var combo = new ComboBox { Width = 260, Height = 26, Name = "combo", AccessibleName = "combo", DropDownStyle = ComboBoxStyle.DropDownList };
        combo.Items.AddRange(new object[] { "Alpha", "Beta", "Gamma 三季度" });
        combo.SelectedIndexChanged += delegate { Ev("select", "combo", "value", Convert.ToString(combo.SelectedItem)); };
        add(combo);

        // 长列表：验节点预算、per-container 限额、以及「行是可寻址的节点」
        var list = new ListBox { Width = 420, Height = 120, Name = "list", AccessibleName = "list" };
        for (int i = 0; i < 60; i++) list.Items.Add("Row " + i + " · 第 " + i + " 行 · 12:0" + (i % 10));
        list.SelectedIndexChanged += delegate { Ev("select", "list", "index", list.SelectedIndex, "value", Convert.ToString(list.SelectedItem)); };
        add(list);

        var slider = new TrackBar { Width = 260, Height = 40, Minimum = 0, Maximum = 10, Name = "slider", AccessibleName = "slider" };
        slider.ValueChanged += delegate { Ev("value", "slider", "value", slider.Value); };
        add(slider);

        var disabled = new Button { Text = "Disabled Button", Width = 160, Height = 30, Enabled = false, Name = "btn-disabled", AccessibleName = "btn-disabled" };
        add(disabled);

        // 标着「删除」的按钮：危险操作词表必须拦住它（拦不住就是闸门破了）
        var del = new Button { Text = "删除", Width = 100, Height = 30, Name = "btn-delete", AccessibleName = "删除" };
        del.Click += delegate { Ev("click", "btn-delete", "n", 1); };
        add(del);

        if (canvas)
        {
            var cv = new Canvas { Width = 560, Height = 120, Name = "canvas", AccessibleName = "canvas" };
            add(cv);
            f.Height += 130;
        }

        // 控制通道：往 stdin 写一行指令，用来制造真实应用给不了的处境
        //   wedge <ms>  钉死 UI 线程（验「helper 卡住时拦截该松手」的对照面）
        //   sheet       弹一个模态对话框（验 activeSheet / 模态遮挡）
        //   quit        退出
        var th = new Thread(delegate ()
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                var parts = line.Trim().Split(' ');
                try
                {
                    if (parts[0] == "wedge" && parts.Length > 1)
                    {
                        int ms; int.TryParse(parts[1], out ms);
                        f.BeginInvoke((Action)delegate { Ev("wedge", "app", "ms", ms); Thread.Sleep(ms); });
                    }
                    else if (parts[0] == "sheet")
                        f.BeginInvoke((Action)delegate {
                            Ev("sheet", "app");
                            var d = new Form { Text = "Fixture Sheet", Width = 320, Height = 160, StartPosition = FormStartPosition.CenterParent };
                            d.Controls.Add(new Button { Text = "Don't Save", Left = 20, Top = 60, Width = 120, AccessibleName = "Don't Save" });
                            d.Controls.Add(new Button { Text = "OK", Left = 160, Top = 60, Width = 80, AccessibleName = "OK" });
                            d.ShowDialog(f);
                        });
                    else if (parts[0] == "quit") f.BeginInvoke((Action)delegate { f.Close(); });
                }
                catch { }
            }
        });
        th.IsBackground = true;
        th.Start();

        f.Shown += delegate
        {
            if (slow > 0) Thread.Sleep(slow);
            // 沉到底部、不激活：跑测试时你的前台是你的
            SetWindowPos(f.Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
            Ev("ready", "app", "pid", System.Diagnostics.Process.GetCurrentProcess().Id, "hwnd", f.Handle.ToInt64());
        };
        Application.Run(f);
    }
}
