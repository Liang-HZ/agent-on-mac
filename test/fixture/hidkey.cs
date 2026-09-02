// 扮演「用户的硬件」。
//
// 为什么非有它不可：项目自己的输入通道（PostMessage 投进目标窗口的消息队列）
// **根本产生不了用户路径的事件**——它绕过全局输入队列，也就绕过了键盘钩子。
// 于是「托管时用户的按键被吞掉」这件事，用项目自己的通道去测等于自问自答。
// 这个程序用 SendInput 发**真实**的系统输入，走的正是用户按键盘那条路：
// 低级钩子看得见它，被托管时应该吞掉它，解锁后应该放它过去。
//
// 受控对照才是重点：同一个键，锁上时不该落、解锁后必须落。只看「没反应」证明
// 不了拦截真的发生过——一次**打偏**的按键也能让测试通过。
//
// 安全闸（默认全开，测试脚本可按需关）：
//   --expect-front <pid>   只在这个进程位于前台时才发；否则拒绝并退 2。
//                          防止测试跑飞时往用户真正在用的窗口里乱敲。
//   --idle <秒>            人在动鼠标键盘就拒绝（GetLastInputInfo），退 3。
//                          注意：我们自己刚发过的输入也会刷新这个计时器，
//                          所以只在**发之前**查一次。
//
// 用法：
//   aom-hidkey.exe key ctrl+a --expect-front 1234
//   aom-hidkey.exe click 800 450 --expect-front 1234
//   aom-hidkey.exe idle                    （只打印距上次人类输入的秒数）
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

static class HidKey
{
    // **必须和 helper 站在同一个坐标空间里**，否则这个工具就是在说谎。
    // UI Automation 报的永远是物理像素；而一个没声明 DPI 感知的进程，它的
    // SetCursorPos/GetCursorPos 被系统虚拟化到「逻辑」空间。本机实测：物理
    // 3840×2160，虚拟化后 2194×1234（175%）——同一个按钮，helper 报 (427,332)，
    // 不感知的进程按这个坐标点下去落在物理 (747,581)，是**另一个窗口**。
    // 于是「用户点了却没反应」被当成拦截成功，受控对照的那一半就废了。
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    static void DeclareDpiAwareness()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { } // PER_MONITOR_AWARE_V2 (Win10 1703+)
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }                 // PROCESS_PER_MONITOR_DPI_AWARE (Win8.1+)
        try { SetProcessDPIAware(); } catch { }                                       // 系统级（Vista+）
    }

    [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] static extern short VkKeyScanW(char ch);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("kernel32.dll")] static extern uint GetTickCount();

    [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize, dwTime; }
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
    [StructLayout(LayoutKind.Explicit)]
    struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;

    static readonly Dictionary<string, ushort> Named = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
    {
        {"return", 0x0D}, {"enter", 0x0D}, {"tab", 0x09}, {"space", 0x20},
        {"delete", 0x08}, {"backspace", 0x08}, {"escape", 0x1B}, {"esc", 0x1B},
        {"left", 0x25}, {"up", 0x26}, {"right", 0x27}, {"down", 0x28},
        {"f1", 0x70}, {"f2", 0x71}, {"f5", 0x74},
    };
    const ushort VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12;

    static int IdleSeconds()
    {
        var li = new LASTINPUTINFO();
        li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref li)) return 0;
        return (int)((GetTickCount() - li.dwTime) / 1000);
    }

    static int Main(string[] argv)
    {
        DeclareDpiAwareness(); // 必须在任何坐标调用之前
        if (argv.Length == 0) { Console.Error.WriteLine("usage: aom-hidkey <key|click|idle> ..."); return 1; }
        var op = argv[0];
        if (op == "idle") { Console.WriteLine(IdleSeconds()); return 0; }

        // ---- 安全闸，发之前查，不是发之后 ----
        int expectFront = -1, needIdle = -1;
        for (int i = 1; i < argv.Length - 1; i++)
        {
            if (argv[i] == "--expect-front") int.TryParse(argv[i + 1], out expectFront);
            if (argv[i] == "--idle") int.TryParse(argv[i + 1], out needIdle);
        }
        if (expectFront > 0)
        {
            int fpid; GetWindowThreadProcessId(GetForegroundWindow(), out fpid);
            if (fpid != expectFront)
            {
                // 前台不是预期的那个 = 测试跑飞了。宁可什么都不做，也不能往用户
                // 正在用的窗口里敲一串 ctrl+a。
                Console.Error.WriteLine("refused: foreground is pid " + fpid + ", expected " + expectFront);
                return 2;
            }
        }
        if (needIdle > 0 && IdleSeconds() < needIdle)
        {
            Console.Error.WriteLine("refused: a human used this machine " + IdleSeconds() + "s ago (need " + needIdle + "s idle)");
            return 3;
        }

        if (op == "key")
        {
            if (argv.Length < 2) { Console.Error.WriteLine("usage: aom-hidkey key <combo>"); return 1; }
            List<ushort> mods; ushort vk;
            if (!Parse(argv[1], out mods, out vk)) { Console.Error.WriteLine("bad combo: " + argv[1]); return 1; }
            var seq = new List<INPUT>();
            foreach (var m in mods) seq.Add(Key(m, false));
            seq.Add(Key(vk, false));
            seq.Add(Key(vk, true));
            for (int i = mods.Count - 1; i >= 0; i--) seq.Add(Key(mods[i], true));
            var arr = seq.ToArray();
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            Console.WriteLine("sent " + sent + "/" + arr.Length + " events for " + argv[1]);
            return sent == arr.Length ? 0 : 4;
        }
        if (op == "click")
        {
            int x, y;
            if (argv.Length < 3 || !int.TryParse(argv[1], out x) || !int.TryParse(argv[2], out y))
            { Console.Error.WriteLine("usage: aom-hidkey click <x> <y>"); return 1; }
            POINT before; GetCursorPos(out before);
            SetCursorPos(x, y);
            Thread.Sleep(30);
            var arr = new[] { Mouse(MOUSEEVENTF_LEFTDOWN), Mouse(MOUSEEVENTF_LEFTUP) };
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            Thread.Sleep(30);
            SetCursorPos(before.X, before.Y);   // 光标还回去，别把用户的鼠标丢在别处
            Console.WriteLine("clicked " + x + "," + y + " (" + sent + "/2 events)");
            return sent == 2 ? 0 : 4;
        }
        Console.Error.WriteLine("unknown op: " + op);
        return 1;
    }

    static bool Parse(string combo, out List<ushort> mods, out ushort vk)
    {
        mods = new List<ushort>(); vk = 0;
        var parts = combo.Split('+').Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
        for (int i = 0; i < parts.Count; i++)
        {
            var t = parts[i].ToLowerInvariant();
            bool last = i == parts.Count - 1;
            if (!last)
            {
                if (t == "shift") { mods.Add(VK_SHIFT); continue; }
                if (t == "ctrl" || t == "control" || t == "cmd") { mods.Add(VK_CONTROL); continue; }
                if (t == "alt" || t == "option") { mods.Add(VK_MENU); continue; }
                return false;
            }
            ushort named;
            if (Named.TryGetValue(t, out named)) { vk = named; return true; }
            if (t.Length == 1)
            {
                var sc = VkKeyScanW(t[0]);
                if (sc == -1) return false;
                vk = (ushort)(sc & 0xFF);
                if ((sc & 0x100) != 0) mods.Add(VK_SHIFT);
                return true;
            }
            return false;
        }
        return false;
    }

    static INPUT Key(ushort vk, bool up)
    {
        return new INPUT { type = INPUT_KEYBOARD,
            u = new InputUnion { ki = new KEYBDINPUT { wVk = vk, dwFlags = up ? KEYEVENTF_KEYUP : 0, dwExtraInfo = IntPtr.Zero } } };
    }
    static INPUT Mouse(uint flags)
    {
        return new INPUT { type = INPUT_MOUSE,
            u = new InputUnion { mi = new MOUSEINPUT { dwFlags = flags, dwExtraInfo = IntPtr.Zero } } };
    }
}
