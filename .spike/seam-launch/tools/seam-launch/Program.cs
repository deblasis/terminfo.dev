using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using Ghostty.Testing;

namespace SeamLaunch;

/// <summary>Parsed command line. Sets are applied in order, later wins.</summary>
internal sealed record LaunchOptions(
    int ParentPid,
    string? Desktop,
    string? Cwd,
    IReadOnlyList<KeyValuePair<string, string>> Sets,
    string Exe,
    IReadOnlyList<string> Args,
    long? Job = null);

/// <summary>What seam-launch prints: values valid in the PARENT process.</summary>
internal sealed record LaunchResult(int Pid, int Tid, long HProcess, long HThread)
{
    public string ToJson() => string.Create(CultureInfo.InvariantCulture,
        $"{{\"pid\":{Pid},\"tid\":{Tid},\"hProcess\":{HProcess},\"hThread\":{HThread}}}");
}

internal static class Program
{
    public const int ExitOk = 0;
    public const int ExitNoIdentity = 3;
    public const int ExitInvalid = 4;
    public const int ExitCreateFailed = 5;
    public const int ExitHandoffFailed = 6;
    public const int ExitJobFailed = 7;
    public const int ExitNoIsolation = 8;
    public const int ExitUsage = 64;

    public const string SeamVariable = "WINTTY_TEST_SEAM";

    public const string Usage =
        "usage: seam-launch --parent <pid> [--job <handle>] [--desktop <name>] [--cwd <dir>] [--set NAME=VALUE]... -- <exe> [args...]";

    /// <summary>
    /// Exit 3's text. Start-SeamSession supplies an identity only to a
    /// harness run from inside a tier tree, so the text names that way in
    /// and tells every other caller to set the variable itself (the release
    /// harness does it with Invoke-WithTestIdentity). seam-launch.ps1's
    /// meaning for exit 3 is this text without the "seam-launch: " prefix.
    /// </summary>
    public const string NoIdentityMessage =
        "seam-launch: no WINTTY_TEST_IDENTITY: a harness run from inside a tier tree gets one from Start-SeamSession; any other caller sets it, for example with Invoke-WithTestIdentity in the release harness";

    public static int Main(string[] argv)
        => Run(argv, Native.ReadEnvironmentBlock(), Console.Out, Console.Error);

    /// <summary>
    /// The whole launch, with the inherited environment passed in so a test
    /// can run it. Identity and seam token are read from those entries, the
    /// same ones the child inherits.
    /// </summary>
    public static int Run(string[] argv, IReadOnlyList<string> inherited, TextWriter stdout, TextWriter stderr)
    {
        var options = ParseArgs(argv, out var usageError);
        if (options is null)
        {
            stderr.WriteLine("seam-launch: " + usageError);
            stderr.WriteLine(Usage);
            return ExitUsage;
        }

        var identity = Lookup(inherited, SeamLaunchProof.IdentityVariable);
        if (string.IsNullOrEmpty(identity))
        {
            stderr.WriteLine(NoIdentityMessage);
            return ExitNoIdentity;
        }
        var reason = Identity.Validate(identity);
        if (reason is not null)
        {
            stderr.WriteLine("seam-launch: " + reason);
            return ExitInvalid;
        }

        // A value that is not a token is not refused: the app's own
        // IsSessionToken reads it as "seam off", and a stale
        // WINTTY_TEST_SEAM=1 in a shell used to launch fine. Such a launch
        // carries no proof (an inherited one is still stripped below).
        string? proof = null;
        var seam = Lookup(inherited, SeamVariable);
        if (seam is not null)
        {
            if (IsSeamToken(seam))
            {
                proof = SeamLaunchProof.Compute(seam, identity);
            }
            else
            {
                stderr.WriteLine("seam-launch: WINTTY_TEST_SEAM is not a seam token; launching without a proof (the app will not open its seam)");
            }
        }

        // The run id is a property of the launch, and the one door is
        // the only component that sees every launch, so it mints the id from
        // the private test pipe when the caller did not set one. Every
        // existing harness (Start-SeamSession, seam-cdb, the WinttyProcess
        // launcher) arms WINTTY_TEST_CONFIG and its own private pipe and has
        // never had a reason to know a run id; requiring one at the door
        // without this left them all refused. A caller that does set one is
        // unchanged: a mismatch is still refused below, because the app's
        // check reads what the child will receive.
        var sets = WithDerivedRunId(inherited, options.Sets);
        var block = BuildEnvironmentBlock(inherited, sets, identity, proof);
        var commandLine = BuildCommandLine(options.Exe, options.Args);

        // The environment the child will actually receive is what
        // this check reads, --set overrides included. Refused before
        // CreateProcessW, so a partial test setup cannot reach the real
        // instance at all. The app repeats the check at startup.
        var effective = EffectiveEnvironment(inherited, sets, identity, proof);
        var verdict = TestIsolation.Examine(
            name => effective.TryGetValue(name, out var value) ? value : null,
            identity);
        if (verdict.Problems.Count > 0)
        {
            foreach (var problem in verdict.Problems)
            {
                stderr.WriteLine("seam-launch: " + problem);
            }

            stderr.WriteLine("seam-launch: refused before CreateProcessW: a test-origin launch must own its config, state, daemon and run id");
            return ExitNoIsolation;
        }

        try
        {
            // The line is written while the child can still be taken back:
            // if it cannot be written, the launch is undone.
            Native.LaunchSuspended(options, commandLine, block, result =>
            {
                stdout.WriteLine(result.ToJson());
                stdout.Flush();
            });
            return ExitOk;
        }
        catch (LaunchException ex)
        {
            stderr.WriteLine("seam-launch: " + ex.Message);
            return ex.ExitCode;
        }
    }

    /// <summary>Strict parse. Null (with the reason) on anything unexpected.</summary>
    public static LaunchOptions? ParseArgs(string[] argv, out string? error)
    {
        error = null;
        int? parent = null;
        long? job = null;
        string? desktop = null, cwd = null;
        var sets = new List<KeyValuePair<string, string>>();
        var i = 0;
        for (; i < argv.Length; i++)
        {
            var a = argv[i];
            if (a == "--")
            {
                break;
            }
            if (a is not ("--parent" or "--job" or "--desktop" or "--cwd" or "--set"))
            {
                error = $"unknown argument '{a}'";
                return null;
            }
            if (i + 1 >= argv.Length)
            {
                error = $"{a} needs a value";
                return null;
            }
            var value = argv[++i];
            switch (a)
            {
                case "--parent":
                    if (parent is not null) { error = "--parent given twice"; return null; }
                    if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var pid) || pid <= 0)
                    {
                        error = $"--parent '{value}' is not a process id";
                        return null;
                    }
                    parent = pid;
                    break;
                case "--job":
                    // A handle value in the PARENT's handle table, in decimal.
                    if (job is not null) { error = "--job given twice"; return null; }
                    if (!long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var handle) || handle <= 0)
                    {
                        error = $"--job '{value}' is not a handle value";
                        return null;
                    }
                    job = handle;
                    break;
                case "--desktop":
                    if (desktop is not null) { error = "--desktop given twice"; return null; }
                    if (value.Length == 0 || value.Contains('\\'))
                    {
                        error = "--desktop needs a desktop name (no window station, no backslash)";
                        return null;
                    }
                    desktop = value;
                    break;
                case "--cwd":
                    if (cwd is not null) { error = "--cwd given twice"; return null; }
                    if (value.Length == 0) { error = "--cwd needs a directory"; return null; }
                    cwd = value;
                    break;
                case "--set":
                    var eq = value.IndexOf('=');
                    if (eq < 0) { error = $"--set '{value}' is not NAME=VALUE"; return null; }
                    var name = value[..eq];
                    var setValue = value[(eq + 1)..];
                    if (name.Length == 0) { error = "--set needs a NAME before '='"; return null; }
                    if (name.Contains('\0') || setValue.Contains('\0'))
                    {
                        error = $"--set {name}: NAME and VALUE may not contain NUL";
                        return null;
                    }
                    if (name.Equals(SeamLaunchProof.IdentityVariable, StringComparison.OrdinalIgnoreCase)
                        || name.Equals(SeamLaunchProof.ProofVariable, StringComparison.OrdinalIgnoreCase))
                    {
                        error = $"--set may not name {name}: seam-launch owns it";
                        return null;
                    }
                    if (name.Equals(SeamVariable, StringComparison.OrdinalIgnoreCase))
                    {
                        // The proof is computed from the inherited token; a
                        // --set token would reach the child unproven.
                        error = $"--set may not name {name}: the token and the proof would disagree";
                        return null;
                    }
                    sets.Add(new(name, setValue));
                    break;
            }
        }
        if (i >= argv.Length)
        {
            error = "missing '--' before the exe";
            return null;
        }
        if (parent is null)
        {
            error = "--parent is required";
            return null;
        }
        i++;
        if (i >= argv.Length || argv[i].Length == 0)
        {
            error = "missing exe after '--'";
            return null;
        }
        // Relative paths are refused, not resolved: this process's current
        // directory is not the caller's (a PowerShell caller's $PWD is not
        // its process directory), so resolving here would quietly start
        // another exe or run in another directory. The caller resolves.
        if (!Path.IsPathFullyQualified(argv[i]))
        {
            error = $"the exe '{argv[i]}' is not a fully qualified path: resolve it in the caller first (seam-launch does not resolve relative paths)";
            return null;
        }
        if (cwd is not null && !Path.IsPathFullyQualified(cwd))
        {
            error = $"--cwd '{cwd}' is not a fully qualified path: resolve it in the caller first (seam-launch does not resolve relative paths)";
            return null;
        }
        return new LaunchOptions(parent.Value, desktop, cwd, sets, argv[i], argv[(i + 1)..], job);
    }

    /// <summary>32 hex characters, either case.</summary>
    public static bool IsSeamToken(string s) => s.Length == 32 && s.All(char.IsAsciiHexDigit);

    /// <summary>The fork's SeamDesk.Quote, verbatim: CommandLineToArgvW's inverse.</summary>
    public static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny([' ', '\t', '\n', '\v', '"']) < 0) return arg;
        var sb = new StringBuilder("\""); int slashes = 0;
        foreach (var c in arg)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append('"'); slashes = 0; continue; }
            sb.Append('\\', slashes); slashes = 0; sb.Append(c);
        }
        sb.Append('\\', slashes * 2); sb.Append('"'); return sb.ToString();
    }

    public static string BuildCommandLine(string exe, IReadOnlyList<string> args)
    {
        var line = new StringBuilder(Quote(exe));
        foreach (var a in args) line.Append(' ').Append(Quote(a ?? ""));
        return line.ToString();
    }

    /// <summary>
    /// The variable's name in a NAME=VALUE entry. A leading '=' belongs to
    /// the name (the per-drive "=C:=C:\dir" entries Windows keeps).
    /// </summary>
    public static string EntryName(string entry)
    {
        var eq = entry.IndexOf('=', 1);
        return eq < 0 ? entry : entry[..eq];
    }

    public static string? Lookup(IReadOnlyList<string> entries, string name)
    {
        foreach (var e in entries)
        {
            var n = EntryName(e);
            if (n.Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return n.Length < e.Length ? e[(n.Length + 1)..] : "";
            }
        }
        return null;
    }

    /// <summary>
    /// The child's effective variables, for checks that must see what the
    /// child will see: inherited entries with the first occurrence winning
    /// (as in the block), --set replacing a name in any case, and the door's
    /// identity added. Mirrors BuildEnvironmentBlock without materialising
    /// the block.
    /// </summary>
    /// <summary>
    /// The caller's <c>--set</c> list, plus the run id the launch already
    /// carries in its private pipe when the caller set none.
    /// </summary>
    /// <remarks>
    /// Only a private test pipe yields an id: a launch without one is left
    /// exactly as the caller made it, so the refusal still names the real
    /// gap (<c>WINTTY_SESSIOND_PIPE</c> is missing or shared) rather than a
    /// run id this door invented for a launch that must not start.
    /// </remarks>
    private static IReadOnlyList<KeyValuePair<string, string>> WithDerivedRunId(
        IReadOnlyList<string> inherited,
        IReadOnlyList<KeyValuePair<string, string>> sets)
    {
        var effective = EffectiveEnvironment(inherited, sets, identity: "", proof: null);
        if (!string.IsNullOrWhiteSpace(effective.GetValueOrDefault(TestIsolation.RunIdVariable)))
        {
            return sets;
        }

        var pipe = effective.GetValueOrDefault(TestIsolation.DaemonPipeVariable);
        var runId = TestIsolation.TestPipeRunId(pipe);
        // Only a canonical id is minted: the pipe pattern admits no other
        // suffix now, and minting a value the app's own predicate rejects
        // would refuse the launch naming a variable the caller never set.
        if (runId is null || !TestIsolation.IsRunId(runId))
        {
            return sets;
        }

        var derived = new List<KeyValuePair<string, string>>(sets)
        {
            new(TestIsolation.RunIdVariable, runId),
        };
        return derived;
    }

    private static Dictionary<string, string> EffectiveEnvironment(
        IReadOnlyList<string> inherited,
        IReadOnlyList<KeyValuePair<string, string>> sets,
        string identity,
        string? proof)
    {
        var vars = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var e in inherited)
        {
            if (e.Length == 0) continue;
            var name = EntryName(e);
            var value = name.Length < e.Length ? e[(name.Length + 1)..] : "";
            vars.TryAdd(name, value);
        }
        // The inherited proof is stripped from the block, so a stale one
        // must not reach the check either.
        vars.Remove(SeamLaunchProof.ProofVariable);
        foreach (var (name, value) in sets)
        {
            vars.Remove(name);
            vars[name] = value;
        }
        vars.Remove(SeamLaunchProof.IdentityVariable);
        vars[SeamLaunchProof.IdentityVariable] = identity;
        if (proof is not null) vars[SeamLaunchProof.ProofVariable] = proof;
        return vars;
    }

    /// <summary>
    /// The child's environment block: the inherited entries minus any
    /// inherited proof, then each --set (replacing a name in any case), then
    /// the identity and the proof. Sorted case-insensitively by name, as
    /// CreateProcessW requires, one entry per name, each NUL-terminated and
    /// the block closed by one more NUL.
    /// </summary>
    public static string BuildEnvironmentBlock(
        IReadOnlyList<string> inherited,
        IReadOnlyList<KeyValuePair<string, string>> sets,
        string identity,
        string? proof)
    {
        var vars = new Dictionary<string, KeyValuePair<string, string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var e in inherited)
        {
            if (e.Length == 0) continue;
            var name = EntryName(e);
            var value = name.Length < e.Length ? e[(name.Length + 1)..] : "";
            // First occurrence wins, as it does in the block Windows reads.
            vars.TryAdd(name, new(name, value));
        }
        vars.Remove(SeamLaunchProof.ProofVariable);
        foreach (var (name, value) in sets)
        {
            vars.Remove(name);
            vars[name] = new(name, value);
        }
        vars.Remove(SeamLaunchProof.IdentityVariable);
        vars[SeamLaunchProof.IdentityVariable] = new(SeamLaunchProof.IdentityVariable, identity);
        if (proof is not null)
        {
            vars[SeamLaunchProof.ProofVariable] = new(SeamLaunchProof.ProofVariable, proof);
        }

        var sb = new StringBuilder();
        foreach (var (name, value) in vars.Values.OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase))
        {
            sb.Append(name).Append('=').Append(value).Append('\0');
        }
        if (sb.Length == 0) sb.Append('\0');
        sb.Append('\0');
        return sb.ToString();
    }
}

internal sealed class LaunchException(int exitCode, string message) : Exception(message)
{
    public int ExitCode { get; } = exitCode;
}

/// <summary>The Win32 half: everything here touches a real process.</summary>
internal static class Native
{
    private const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000, CREATE_UNICODE_ENVIRONMENT = 0x400;
    private const uint PROCESS_DUP_HANDLE = 0x40;
    private const uint DUPLICATE_CLOSE_SOURCE = 0x1, DUPLICATE_SAME_ACCESS = 0x2;
    private const uint JOB_OBJECT_ASSIGN_PROCESS = 0x0001, JOB_OBJECT_QUERY = 0x0004;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOW
    {
        public int cb; public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute;
        public uint dwFlags; public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string? cwd, ref STARTUPINFOW si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr srcProc, IntPtr src, IntPtr dstProc, out IntPtr dst, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetEnvironmentStringsW();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool FreeEnvironmentStringsW(IntPtr block);

    /// <summary>
    /// Test hook: called on the launching thread with the child's pid right
    /// after CreateProcessW succeeds, so a test can hold the child and prove
    /// a failed launch left nothing behind. Never set outside the tests.
    /// </summary>
    [ThreadStatic] internal static Action<int>? ChildCreatedHook;

    // Exposed for the live test, which plays the parent.
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint ResumeThread(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool GetExitCodeProcess(IntPtr h, out uint code);

    /// <summary>
    /// This process's environment, entry for entry, including the per-drive
    /// "=C:" entries Environment.GetEnvironmentVariables drops.
    /// </summary>
    public static IReadOnlyList<string> ReadEnvironmentBlock()
    {
        var block = GetEnvironmentStringsW();
        if (block == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetEnvironmentStringsW");
        try
        {
            var entries = new List<string>();
            var p = block;
            while (true)
            {
                var s = Marshal.PtrToStringUni(p)!;
                if (s.Length == 0) break;
                entries.Add(s);
                p += (s.Length + 1) * 2;
            }
            return entries;
        }
        finally { FreeEnvironmentStringsW(block); }
    }

    private static string Win32Message(int err) => $"{new Win32Exception(err).Message} (error {err})";

    /// <summary>
    /// Puts the suspended child into the caller's job: <paramref name="jobValue"/>
    /// is a handle value in the PARENT, duplicated here with just the rights
    /// assignment needs. With --job, the child is in the harness's
    /// (kill-on-close) job before seam-launch hands anything back, so a
    /// harness that dies before it has parsed the line takes the child with it.
    /// </summary>
    private static void AssignToCallersJob(IntPtr parent, long jobValue, IntPtr child)
    {
        if (!DuplicateHandle(parent, new IntPtr(jobValue), GetCurrentProcess(), out var local,
                JOB_OBJECT_ASSIGN_PROCESS | JOB_OBJECT_QUERY, false, 0))
        {
            throw new LaunchException(Program.ExitJobFailed, $"could not put the new process in the caller's job: {Win32Message(Marshal.GetLastWin32Error())}");
        }
        try
        {
            if (!AssignProcessToJobObject(local, child))
            {
                throw new LaunchException(Program.ExitJobFailed, $"could not put the new process in the caller's job: {Win32Message(Marshal.GetLastWin32Error())}");
            }
        }
        finally
        {
            CloseHandle(local);
        }
    }

    /// <summary>
    /// Creates the child suspended and hands it to the parent:
    /// <paramref name="handOver"/> runs with the parent-side handles and must
    /// write the line; if it throws, the child is killed and the handles
    /// taken back, as for every other failure after the child exists.
    /// </summary>
    public static void LaunchSuspended(LaunchOptions o, string commandLine, string envBlock, Action<LaunchResult> handOver)
    {
        var si = new STARTUPINFOW { cb = Marshal.SizeOf<STARTUPINFOW>() };
        IntPtr deskPath = IntPtr.Zero, env = IntPtr.Zero;
        PROCESS_INFORMATION pi;
        bool ok;
        int createErr = 0;
        try
        {
            if (o.Desktop is not null)
            {
                deskPath = Marshal.StringToHGlobalUni("WinSta0\\" + o.Desktop);
                si.lpDesktop = deskPath;
            }
            env = Marshal.StringToHGlobalUni(envBlock);
            ok = CreateProcessW(o.Exe, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false,
                CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, env, o.Cwd, ref si, out pi);
            if (!ok) createErr = Marshal.GetLastWin32Error();
        }
        finally
        {
            if (deskPath != IntPtr.Zero) Marshal.FreeHGlobal(deskPath);
            if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
        }
        if (!ok)
        {
            throw new LaunchException(Program.ExitCreateFailed, $"CreateProcessW failed for {o.Exe}: {Win32Message(createErr)}");
        }

        ChildCreatedHook?.Invoke(pi.dwProcessId);

        // From here on the child exists, suspended. Any failure kills it:
        // nothing may be left running that no harness holds a handle to.
        // The order is fixed: the caller's job (with --job), then the two
        // handles into the parent, then the line; only after the line is out
        // does the parent own the child.
        IntPtr parent = IntPtr.Zero, dupProcess = IntPtr.Zero, dupThread = IntPtr.Zero;
        try
        {
            parent = OpenProcess(PROCESS_DUP_HANDLE, false, o.ParentPid);
            if (parent == IntPtr.Zero)
            {
                throw new LaunchException(Program.ExitHandoffFailed, $"OpenProcess({o.ParentPid}) failed: {Win32Message(Marshal.GetLastWin32Error())}");
            }
            if (o.Job is long job)
            {
                AssignToCallersJob(parent, job, pi.hProcess);
            }
            var self = GetCurrentProcess();
            if (!DuplicateHandle(self, pi.hProcess, parent, out dupProcess, 0, false, DUPLICATE_SAME_ACCESS))
            {
                dupProcess = IntPtr.Zero;
                throw new LaunchException(Program.ExitHandoffFailed, $"DuplicateHandle(process) failed: {Win32Message(Marshal.GetLastWin32Error())}");
            }
            if (!DuplicateHandle(self, pi.hThread, parent, out dupThread, 0, false, DUPLICATE_SAME_ACCESS))
            {
                dupThread = IntPtr.Zero;
                throw new LaunchException(Program.ExitHandoffFailed, $"DuplicateHandle(thread) failed: {Win32Message(Marshal.GetLastWin32Error())}");
            }
            try
            {
                handOver(new LaunchResult(pi.dwProcessId, pi.dwThreadId, dupProcess.ToInt64(), dupThread.ToInt64()));
            }
            catch (Exception ex) when (ex is not LaunchException)
            {
                throw new LaunchException(Program.ExitHandoffFailed, $"could not write the launch line: {ex.Message}");
            }
        }
        catch
        {
            TerminateProcess(pi.hProcess, 1);
            // TerminateProcess only starts the kill. Wait for it, so the exe
            // is unlocked and the child gone by the time this tool exits.
            WaitForSingleObject(pi.hProcess, 10_000);
            // Take back whatever was already placed in the parent.
            if (dupThread != IntPtr.Zero) DuplicateHandle(parent, dupThread, IntPtr.Zero, out _, 0, false, DUPLICATE_CLOSE_SOURCE);
            if (dupProcess != IntPtr.Zero) DuplicateHandle(parent, dupProcess, IntPtr.Zero, out _, 0, false, DUPLICATE_CLOSE_SOURCE);
            throw;
        }
        finally
        {
            if (parent != IntPtr.Zero) CloseHandle(parent);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
    }
}
