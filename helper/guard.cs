// 安全闸：文本注入分档、应用级同意、不可逆操作确认。
//
// 三道闸都挂在**目标解析**上（Apps.Resolve / Refs.Get 之后立刻过），
// 不是逐个命令上——加新命令绕不过去。这是 mac 侧的设计，逐字沿用。
//
// 配置由**人**掌握：<stateDir>/config.json。任何 desktop_* 工具都不许读写它
// （helper 只在「永久允许」那一档写回 app_consent.allow，那是人在面板上按的）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

static class Guard
{
    internal static string StateDir()
    {
        var env = Environment.GetEnvironmentVariable("AGENT_ON_MAC_STATE_DIR");
        if (!string.IsNullOrEmpty(env)) return env;
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agent-on-mac");
    }
    static string ConfigPath() { return Path.Combine(StateDir(), "config.json"); }

    static Dictionary<string, object> ReadConfig()
    {
        try
        {
            var f = ConfigPath();
            if (!File.Exists(f)) return new Dictionary<string, object>();
            var txt = File.ReadAllText(f, Encoding.UTF8);
            return Helper.Json.Deserialize<Dictionary<string, object>>(txt) ?? new Dictionary<string, object>();
        }
        catch { return new Dictionary<string, object>(); } // 写坏了就按缺省，绝不因此瘫痪
    }

    static List<string> StrList(Dictionary<string, object> d, string key)
    {
        object v; if (d == null || !d.TryGetValue(key, out v)) return new List<string>();
        var arr = v as System.Collections.IEnumerable;
        if (arr == null) return new List<string>();
        return arr.Cast<object>().Select(x => Convert.ToString(x)).Where(s => !string.IsNullOrEmpty(s)).ToList();
    }
    static Dictionary<string, object> Sub(Dictionary<string, object> d, string key)
    {
        object v; if (d != null && d.TryGetValue(key, out v)) return v as Dictionary<string, object>;
        return null;
    }

    // ------------------------------------------------------- 文本注入分档
    //
    // 往终端里打字 = 以用户的全部权限执行命令，绕开 agent 自己那套命令审批。
    // 所以对终端类应用，type/key/set_value 一律拒绝；要驱动终端 UI 只能走单独的
    // 工具名 desktop_type_shell，由宿主按工具名单独授权。
    static readonly HashSet<string> Terminals = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "windowsterminal", "wt", "cmd", "powershell", "pwsh", "conhost", "mintty", "putty",
        "alacritty", "wezterm", "hyper", "cmder", "conemu", "conemu64", "tabby", "fluentterminal",
        "git-bash", "bash", "ubuntu", "debian", "kali", "openssh", "ssh", "termius", "xshell", "securecrt", "mobaxterm",
    };
    static readonly HashSet<string> Ides = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "code", "code - insiders", "codium", "vscodium", "cursor", "trae", "trae cn", "zed", "sublime_text",
        "idea64", "pycharm64", "webstorm64", "goland64", "clion64", "rider64", "rubymine64", "phpstorm64",
        "devenv", "atom", "notepad++",
    };

    static IEnumerable<string> Identifiers(Process proc)
    {
        yield return proc.ProcessName;
        var prod = Apps.ProductName(proc);
        if (!string.IsNullOrEmpty(prod)) yield return prod;
        string exe = null;
        try { exe = Path.GetFileNameWithoutExtension(proc.MainModule.FileName); } catch { }
        if (!string.IsNullOrEmpty(exe)) yield return exe;
    }

    static bool InGroup(Process proc, string group)
    {
        var set = group == "@terminals" ? Terminals : group == "@ides" ? Ides : null;
        if (set == null) return false;
        var extra = Environment.GetEnvironmentVariable(group == "@terminals" ? "AGENT_ON_MAC_TERMINALS_EXTRA" : "AGENT_ON_MAC_IDES_EXTRA");
        var extras = string.IsNullOrEmpty(extra) ? new List<string>() : extra.Split(',').Select(s => s.Trim()).ToList();
        foreach (var id in Identifiers(proc))
        {
            if (set.Contains(id)) return true;
            if (extras.Any(x => string.Equals(x, id, StringComparison.OrdinalIgnoreCase))) return true;
            // JetBrains 系一律算 IDE
            if (group == "@ides" && id.IndexOf("jetbrains", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        return false;
    }

    static bool Listed(Process proc, List<string> list, out bool viaGroup)
    {
        viaGroup = false;
        foreach (var entry in list)
        {
            if (entry.StartsWith("@")) { if (InGroup(proc, entry)) { viaGroup = true; return true; } continue; }
            foreach (var id in Identifiers(proc))
                if (string.Equals(entry, id, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    /// kind: type | key | set_value（普通注入） · type_shell（shell 档专用）
    internal static void TextInput(Process proc, string kind)
    {
        var cfg = ReadConfig();
        var ti = Sub(cfg, "textInput");
        var allow = StrList(ti, "allow");
        var block = StrList(ti, "block");
        var envBlock = Environment.GetEnvironmentVariable("AGENT_ON_MAC_TEXT_INPUT_BLOCK");
        var envAllow = Environment.GetEnvironmentVariable("AGENT_ON_MAC_TEXT_INPUT_ALLOW");
        if (!string.IsNullOrEmpty(envBlock)) block.AddRange(envBlock.Split(',').Select(s => s.Trim()));
        if (!string.IsNullOrEmpty(envAllow)) allow.AddRange(envAllow.Split(',').Select(s => s.Trim()));

        bool g;
        bool exactBlock = Listed(proc, block.Where(b => !b.StartsWith("@")).ToList(), out g);
        bool exactAllow = Listed(proc, allow.Where(a => !a.StartsWith("@")).ToList(), out g);
        bool groupBlock = Listed(proc, block.Where(b => b.StartsWith("@")).ToList(), out g);
        bool groupAllow = Listed(proc, allow.Where(a => a.StartsWith("@")).ToList(), out g);
        bool builtinShell = InGroup(proc, "@terminals");

        // 优先级：精确 block > 精确 allow > 组 block > 组 allow > 内置 @terminals 拒绝
        bool isShellTarget;
        if (exactBlock) isShellTarget = true;
        else if (exactAllow) isShellTarget = false;
        else if (groupBlock) isShellTarget = true;
        else if (groupAllow) isShellTarget = false;
        else isShellTarget = builtinShell;

        var name = Helper.FriendlyName(proc);
        if (kind == "type_shell")
        {
            if (!isShellTarget)
                throw new HelperError("not_shell_target: " + name + " is not a terminal; desktop_type_shell is only for" +
                    " shell-capable targets and is not a general typing bypass — use desktop_input");
            return;
        }
        if (!isShellTarget) return;
        // 为什么被拒，要说准确：内置终端名单 ≠ 用户自己拉黑的应用。对一个被用户手动
        // 屏蔽的记事本说「打字会执行 shell 命令」是假话，而假的理由会把调用方引向
        // 错误的下一步（去找 type_shell，而那条路对非终端根本不开）。
        if (builtinShell || groupBlock)
            throw new HelperError("blocked_shell_input: typing into " + name + " runs shell commands with the user's full" +
                " privileges, bypassing your own shell tool's approval. Use your Bash/shell tool to run commands; to drive this" +
                " app's UI use desktop_type_shell (a separate tool your host permission-prompts for). The USER can override" +
                " per-app in " + ConfigPath() + ": {\"textInput\":{\"allow\":[\"" + proc.ProcessName + "\"]}}");
        throw new HelperError("blocked_shell_input: the user put " + name + " on their textInput.block list, which declares it" +
            " shell-capable — so ordinary typing is refused here for the same reason it is in a terminal. Reading, clicking," +
            " menus and screenshots are unaffected. If you genuinely need to drive its UI by typing, that is what" +
            " desktop_type_shell is for (your host prompts for that tool separately). Only the user can change the list," +
            " by hand-editing " + ConfigPath() + "; no desktop_* tool may touch that file.");
    }

    // ------------------------------------------------------- 应用级同意
    //
    // 首次触碰任何应用（**读也算触碰**）先问人。Windows 上没有系统级 TCC 授权闸，
    // 所以这一层就是唯一的「哪些应用能被 agent 碰」的边界，更要守住。
    static readonly HashSet<string> SessionConsent = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    static readonly object ConsentLock = new object();

    /// 确认面板该跟着**被操作的那扇窗**走：要确认的事发生在哪块屏上，
    /// 问句就该出现在哪块屏上。取不到就返回 Zero，由 Prompt 自己按前台/光标兜底。
    static IntPtr AnchorFor(int pid)
    {
        try
        {
            var wins = Tree.RealWindows(pid).Where(w => !w.Minimized).ToList();
            if (wins.Count == 0) return IntPtr.Zero;
            return wins.OrderByDescending(w => (long)(w.Rect.Right - w.Rect.Left) * (w.Rect.Bottom - w.Rect.Top)).First().HWnd;
        }
        catch { return IntPtr.Zero; }
    }

    internal static void TouchApp(Process proc)
    {
        var cfg = ReadConfig();
        var ac = Sub(cfg, "app_consent");
        var mode = ac != null ? Helper.StrOr(ac, "mode", "ask") : "ask";
        var name = Helper.FriendlyName(proc);
        var key = proc.ProcessName.ToLowerInvariant();

        if (ac != null)
        {
            bool g;
            if (Listed(proc, StrList(ac, "deny"), out g))
                throw new HelperError("app_consent_deny_by_policy: the user's config refuses agent access to " + name +
                    "; only they can change it (" + ConfigPath() + ")");
            if (Listed(proc, StrList(ac, "allow"), out g)) return;
        }
        if (mode == "off") return;
        lock (ConsentLock) { if (SessionConsent.Contains(key)) return; }

        // 测试缝：AGENT_ON_MAC_TEST_CONSENT / <stateDir>/test-consent
        var seam = TestSeam("AGENT_ON_MAC_TEST_CONSENT", "test-consent");
        if (seam != null)
        {
            switch (seam)
            {
                case "session": lock (ConsentLock) SessionConsent.Add(key); return;
                case "once": return;
                case "allow": lock (ConsentLock) SessionConsent.Add(key); return;
                case "deny": throw new HelperError("app_consent_declined: a person refused agent access to " + name);
                case "timeout": throw new HelperError("app_consent_timeout: nobody answered the access prompt for " + name +
                    " — this is NOT a refusal; ask the user, then try again");
            }
        }

        var answer = Prompt.Ask(
            "允许 agent 操作「" + name + "」吗？",
            "agent 第一次触碰这个应用（读取界面也算）。",
            new[] { "拒绝", "允许一次", "本会话允许", "永久允许" }, AnchorFor(proc.Id));
        switch (answer)
        {
            case 1: return;
            case 2: lock (ConsentLock) SessionConsent.Add(key); return;
            case 3:
                lock (ConsentLock) SessionConsent.Add(key);
                PersistConsent(proc.ProcessName);
                return;
            case -1:
                throw new HelperError("app_consent_timeout: nobody answered the access prompt for " + name +
                    " — this is NOT a refusal; ask the user, then try again");
            default:
                throw new HelperError("app_consent_declined: a person refused agent access to " + name +
                    "; do NOT retry or look for another route — tell them what you were doing and wait");
        }
    }

    /// 「永久允许」是唯一会写 config.json 的路径，而且只在人按下那颗按钮时。
    static void PersistConsent(string processName)
    {
        try
        {
            Directory.CreateDirectory(StateDir());
            var cfg = ReadConfig();
            var ac = Sub(cfg, "app_consent") ?? new Dictionary<string, object>();
            var allow = StrList(ac, "allow");
            if (!allow.Any(a => string.Equals(a, processName, StringComparison.OrdinalIgnoreCase))) allow.Add(processName);
            ac["allow"] = allow.Cast<object>().ToList();
            cfg["app_consent"] = ac;
            var tmp = ConfigPath() + ".tmp";
            File.WriteAllText(tmp, Helper.Json.Serialize(cfg), new UTF8Encoding(false));
            if (File.Exists(ConfigPath())) File.Delete(ConfigPath());
            File.Move(tmp, ConfigPath());
        }
        catch { } // 落盘失败不该让这次操作失败——本会话的授权仍然生效
    }

    // ------------------------------------------------------- 不可逆操作确认
    //
    // 只拦真正不可逆的那几类：quit、带修饰键的删除、以及标着「删除/移到回收站/
    // 不保存」这类词的控件。普通 delete/backspace **刻意不算**——每次改字都会按到，
    // 天天弹窗只会让人学会闭眼点掉。
    // 按钮上的字是**目标应用的界面语言**决定的，而那是这台机器的运行时属性，
    // 不是我们能在编译期知道的。只列英文和简体中文，等于在德语/日语/繁中机器上
    // 让这道闸**整个消失**（不是降级，是不存在）——一颗写着 Löschen / 削除 / 刪除
    // 的按钮会被直接按下去，一句都不问。
    //
    // 所以：内置表尽量覆盖常见界面语言，并且**允许用户自己加**（config.json 的
    // destructive.terms，见 ExtraDestructiveTerms）——加一门语言不必重新编译。
    // 这仍然是「尽力而为，不是安全保证」：一颗写着「确定」却在删东西的按钮拦不住。
    // 真正的兜底是另一条已有的规则：**读不到标签、或标签根本没有，一律按需要确认处理**。
    static readonly string[] BuiltinDestructiveTerms = {
        // en
        "delete", "move to trash", "move to recycle bin", "remove", "discard", "don't save", "dont save",
        "erase", "empty trash", "empty recycle bin", "permanently delete", "uninstall", "format",
        // zh-CN / zh-TW（刪 与 删 是不同的字，两个都要）
        "删除", "刪除", "移到废纸篓", "移到回收站", "移至回收筒", "移除", "丢弃", "丟棄", "不保存", "不儲存",
        "抹掉", "清空回收站", "清空回收筒", "永久删除", "永久刪除", "卸载", "解除安裝", "格式化",
        // de / fr / es / pt / it
        "löschen", "entfernen", "verwerfen", "nicht speichern", "deinstallieren",
        "supprimer", "effacer", "ne pas enregistrer", "désinstaller",
        "eliminar", "borrar", "descartar", "no guardar", "desinstalar",
        "excluir", "remover", "descartar", "não salvar", "desinstalar",
        "elimina", "rimuovi", "non salvare", "disinstalla",
        // ja / ko / ru
        "削除", "ごみ箱に移動", "保存しない", "アンインストール",
        "삭제", "휴지통으로 이동", "저장 안 함", "제거",
        "удалить", "удаление", "не сохранять", "очистить корзину",
    };

    /// 用户在 config.json 里补的词：{"destructive":{"terms":["Löschen","Törle"]}}。
    /// 机器的界面语言我们猜不全，但**用它的人知道**——给他一条不必改代码的路。
    static List<string> ExtraDestructiveTerms()
    {
        try { return StrList(Sub(ReadConfig(), "destructive"), "terms"); }
        catch { return new List<string>(); }
    }

    static string[] DestructiveTerms
    {
        get
        {
            var extra = ExtraDestructiveTerms();
            if (extra.Count == 0) return BuiltinDestructiveTerms;
            return BuiltinDestructiveTerms.Concat(extra).ToArray();
        }
    }
    static readonly HashSet<string> SessionDestructive = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    static string TestSeam(string envName, string fileName)
    {
        var f = Path.Combine(StateDir(), fileName);
        try { if (File.Exists(f)) { var v = File.ReadAllText(f).Trim(); File.Delete(f); if (v.Length > 0) return v; } } catch { }
        var e = Environment.GetEnvironmentVariable(envName);
        return string.IsNullOrEmpty(e) ? null : e.Trim();
    }

    static bool LooksDestructive(string label)
    {
        if (string.IsNullOrEmpty(label)) return false;
        var s = label.Trim().TrimEnd('…', '.', ':', ' ', '∙').Replace('’', '\'').ToLowerInvariant();
        if (s.Length > 48) return false;   // 长句子不是按钮标签
        foreach (var term in DestructiveTerms)
        {
            if (!s.StartsWith(term)) continue;
            if (term.Any(c => c > 127)) return true;             // 中日韩：前缀匹配即可
            if (s.Length == term.Length) return true;
            var next = s[term.Length];
            if (!char.IsLetterOrDigit(next)) return true;        // 词边界
        }
        return false;
    }

    /// 元素路径的危险闸：读出控件标签，走同一套词表。
    internal static void ConfirmForElement(AutomationElement el, Process proc, string kind)
    {
        string label = null;
        try { label = el.Current.Name; } catch { }
        if (string.IsNullOrEmpty(label)) { try { label = el.Current.HelpText; } catch { } }
        if (!LooksDestructive(label)) return;
        Confirm(kind, label, proc.Id);
    }

    /// 坐标路径的危险闸：控件的坐标是白给的，只拦 ref 那条路等于把闸旁边留了扇门。
    /// **读不到控件、或控件根本没有标签，一律按需要确认处理**（失败偏安全）。
    internal static void ConfirmForPoint(Win32.POINT pt, Process proc)
    {
        AutomationElement el = null;
        try { el = AutomationElement.FromPoint(new System.Windows.Point(pt.X, pt.Y)); } catch { }
        if (el == null)
        {
            Confirm("click", "(unreadable control at " + pt.X + "," + pt.Y + ")", proc.Id);
            return;
        }
        string label = null;
        try { label = el.Current.Name; } catch { }
        if (string.IsNullOrEmpty(label))
        {
            Confirm("click", "(unlabelled control at " + pt.X + "," + pt.Y + ")", proc.Id);
            return;
        }
        if (LooksDestructive(label)) Confirm("click", label, proc.Id);
    }

    /// 三个答案：拒绝 / 允许一次 / 本会话允许。**60 秒无人回应＝拒绝**。
    internal static void Confirm(string kind, string what, int pid)
    {
        var cfg = ReadConfig();
        var d = Sub(cfg, "destructive");
        var mode = d != null ? Helper.StrOr(d, "mode", "ask") : "ask";
        if (mode == "allow") return;
        if (mode == "deny")
            throw new HelperError("destructive_deny_by_policy: this machine or conversation is set to refuse irreversible" +
                " operations without prompting; only the user can change that");

        string key;
        try { key = Helper.FriendlyName(Process.GetProcessById(pid)); } catch { key = "pid" + pid; }
        lock (ConsentLock) { if (SessionDestructive.Contains(key)) return; }

        var seam = TestSeam("AGENT_ON_MAC_TEST_CONFIRM", "test-confirm");
        if (seam != null)
        {
            switch (seam)
            {
                case "once": return;
                case "session": lock (ConsentLock) SessionDestructive.Add(key); return;
                case "deny": throw new HelperError("destructive_declined: a human said no to " + kind + " \"" + what + "\"");
                case "timeout": throw new HelperError("destructive_timeout: nobody answered in time (this is NOT a refusal)");
            }
        }

        var verb = kind == "quit" ? "退出" : kind == "key" ? "按下" : "点击";
        var answer = Prompt.Ask(
            "确认" + verb + "「" + what + "」？",
            "这个操作不可撤销。60 秒无人回应视为拒绝。",
            new[] { "拒绝", "允许一次", "本会话允许" }, AnchorFor(pid));
        switch (answer)
        {
            case 1: return;
            case 2: lock (ConsentLock) SessionDestructive.Add(key); return;
            case -1: throw new HelperError("destructive_timeout: nobody answered in time for " + kind + " \"" + what +
                "\" — this is NOT a refusal; ask the user, and calling again raises a fresh prompt");
            default: throw new HelperError("destructive_declined: a human said no to " + kind + " \"" + what +
                "\" — do NOT retry and do not seek another route to the same effect; tell them what you were doing and wait");
        }
    }
}
