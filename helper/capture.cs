// 截图：**一个窗口**，不是整屏——用户的其他窗口不该进画面。
//
// PrintWindow(PW_RENDERFULLCONTENT) 直接向窗口要位图：不需要它在前台、不需要它没被
// 挡住，也不需要 mac 那样的「屏幕录制」授权（Windows 没有这道闸）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Automation;

static class Capture
{
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    const uint PW_RENDERFULLCONTENT = 0x00000002;

    internal static object Window(Dictionary<string, object> p)
    {
        Apps.WinInfo info = null;
        Process proc;
        var rf = Helper.StrOr(p, "ref", null);
        if (!string.IsNullOrEmpty(rf))
        {
            int pid; var el = Refs.Get(rf, out pid);
            try { proc = Process.GetProcessById(pid); } catch { throw new HelperError("app_gone: pid " + pid + " is gone"); }
            Guard.TouchApp(proc);
            // 元素所在的**窗口**（盖在父窗口上的 sheet 是另一个窗口）
            IntPtr h = IntPtr.Zero;
            var cur = el;
            while (cur != null && h == IntPtr.Zero)
            {
                try { var n = cur.Current.NativeWindowHandle; if (n != 0) h = new IntPtr(n); } catch { }
                if (h == IntPtr.Zero) cur = TreeWalker.RawViewWalker.GetParent(cur);
            }
            if (h == IntPtr.Zero) throw new HelperError("cannot find the window that " + rf + " lives in");
            info = Apps.WindowsOf(pid, true).FirstOrDefault(w => w.HWnd == h);
            if (info == null)
            {
                Win32.RECT r; Win32.GetWindowRect(h, out r);
                info = new Apps.WinInfo { HWnd = h, Pid = pid, Rect = r, Title = Win32.WindowTitle(h) };
            }
        }
        else
        {
            string how; proc = Apps.Resolve(p, out how);
            Guard.TouchApp(proc);
            var wins = Apps.WindowsOf(proc.Id, false).Where(w => !w.Minimized).ToList();
            if (wins.Count == 0) throw new HelperError("no_windows: " + Helper.FriendlyName(proc) + " has no window on screen" + Tree.EnvSnapshot());
            var fg = Win32.GetForegroundWindow();
            info = wins.FirstOrDefault(w => w.HWnd == fg) ?? wins[0];
        }

        int w0 = info.Rect.Right - info.Rect.Left, h0 = info.Rect.Bottom - info.Rect.Top;
        if (w0 <= 0 || h0 <= 0) throw new HelperError("the window has no on-screen area to capture");

        var path = Path.Combine(Path.GetTempPath(), "agent-on-mac-" + DateTime.UtcNow.Ticks + ".png");
        using (var bmp = new Bitmap(w0, h0, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(bmp))
            {
                var hdc = g.GetHdc();
                bool ok;
                try { ok = PrintWindow(info.HWnd, hdc, PW_RENDERFULLCONTENT); }
                finally { g.ReleaseHdc(hdc); }
                if (!ok)
                {
                    // 回落：从屏幕上抠这块区域（要求窗口确实露着）
                    g.CopyFromScreen(info.Rect.Left, info.Rect.Top, 0, 0, new Size(w0, h0));
                }
            }
            bmp.Save(path, ImageFormat.Png);
        }
        return new Dictionary<string, object> { { "path", path }, { "width", w0 }, { "height", h0 } };
    }
}
