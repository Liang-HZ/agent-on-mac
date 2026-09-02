// 会话环境：锁屏 / 是否在本机控制台。
//
// 「读出来是空的」有好几种原因，必须能分开：屏幕锁了、会话不在控制台、应用真的没
// 窗口。mac 侧用 CGSessionCopyCurrentDictionary，Windows 用 WTS API。
using System;
using System.Runtime.InteropServices;

static class Session
{
    [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(uint pid, out uint sessionId);
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);

    const uint DESKTOP_SWITCHDESKTOP = 0x0100;

    /// 锁屏时输入桌面是 Winlogon 的安全桌面，普通进程打不开它——以此判定。
    internal static bool ScreenLocked()
    {
        var h = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
        if (h == IntPtr.Zero) return true;
        CloseDesktop(h);
        return false;
    }

    /// 本进程的会话是不是当前控制台会话（远程/切换用户时为 false）。
    internal static bool OnConsole()
    {
        try
        {
            uint mine;
            if (!ProcessIdToSessionId(GetCurrentProcessId(), out mine)) return true;
            return mine == WTSGetActiveConsoleSessionId();
        }
        catch { return true; }
    }
}
