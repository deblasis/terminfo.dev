using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

// Lives in Ghostty.Core so the app, the door (linked) and Ghostty.Tests (a
// ProjectReference to Core) all compile the same policy. It was placed under
// Ghostty/ first, where Ghostty.Tests could not see it.
namespace Ghostty.Testing;

/// <summary>
/// A launch that carries test origin must be a complete, provable
/// isolated launch. This class is compiled into both the app and the
/// seam-launch door (the copy at windows/tools/seam-launch links this file),
/// so the door enforces before CreateProcessW what the app enforces again
/// at startup. It does not trust an inherited config path: it adjudicates
/// the values themselves.
///
/// The founder's observed shape is the key one: WINTTY_TEST_IDENTITY was
/// set, WINTTY_TEST_CONFIG was not, and the app wrote real state. Identity
/// alone is therefore refused rather than treated as a partial test setup,
/// because every launch is either a real launch (no test origin) or a test
/// launch (the whole set), and a tester cannot be asked to notice the
/// difference.
///
/// Pure path/environment checks: no WinUI, no libghostty, no window. The
/// canonical temp anchor is the known-folder %LOCALAPPDATA%\Temp, never
/// Path.GetTempPath, which follows TMP/TEMP - the same actor this checks.
/// The caller supplies the under-temp predicate so the app can use
/// TestConfigGuard's final-path resolution (junctions and device paths
/// included) and the door can use its own plain comparison.
/// </summary>
public static class TestIsolation
{
    public const string ConfigVariable = "WINTTY_TEST_CONFIG";
    public const string IdentityVariable = "WINTTY_TEST_IDENTITY";
    public const string ProofVariable = "WINTTY_TEST_LAUNCH_PROOF";
    public const string RunIdVariable = "WINTTY_TEST_RUN_ID";
    public const string SeamVariable = "WINTTY_TEST_SEAM";
    public const string StateBaseVariable = "WINTTY_STATE_BASE";
    public const string ConfigRootVariable = "XDG_CONFIG_HOME";
    public const string StateRootVariable = "XDG_STATE_HOME";
    public const string CacheRootVariable = "XDG_CACHE_HOME";
    public const string DaemonPipeVariable = "WINTTY_SESSIOND_PIPE";
    public const string DaemonDataVariable = "WINTTY_SESSIOND_DATA_DIR";
    public const string DaemonLogVariable = "WINTTY_SESSIOND_LOG_FILE";
    public const string DaemonBinVariable = "WINTTY_SESSIOND_BIN_DIR";

    /// <summary>
    /// The one opt-in that relaxes the AUMID half of the policy, and only
    /// that half: a harness that verifies the INSTALLED identity's toast
    /// registration has to launch under the shipped AUMID (the release cut's
    /// smoke is the only caller, and it snapshots and restores that
    /// registration). Not an origin - a launch carrying only this is a real
    /// launch, so it cannot make the policy apply to anything.
    /// </summary>
    public const string AllowInstalledAumidVariable = "WINTTY_TEST_ALLOW_INSTALLED_AUMID";

    private static readonly Regex RunIdShape =
        new("^[0-9a-f]{32}$", RegexOptions.CultureInvariant);

    private static readonly Regex TestPipeShape =
        new(@"^\\\\.\\pipe\\winttyd-test-([0-9a-f]{32})$", RegexOptions.CultureInvariant);

    /// <summary>
    /// The suffix a build that is not a release cut carries on its pack id,
    /// and therefore on the AUMID derived from it: no installer ships one
    /// (<c>windows/Directory.Build.props</c> appends it unless the build is
    /// release-stamped, and the identity patch derives
    /// <c>BuildInfo.AumId</c> from that same pack id). A test launch must
    /// run under a <c>.Dev</c> identity; a bare one is the installed app's.
    /// </summary>
    public const string PrivateAumIdSuffix = ".Dev";

    private static string? _capturedIdentity;
    private static string? _capturedProof;

    /// <summary>
    /// The TESTSEAM build captures and clears the identity and proof before
    /// any managed code can read the environment, so a real app instance
    /// launched from a test seam never carries them. The guard still needs
    /// to know this is a test launch; this is where it reads that fact.
    /// </summary>
    public static void Capture(string? identity, string? proof)
    {
        _capturedIdentity = identity;
        _capturedProof = proof;
    }

    public static string? CapturedIdentity => _capturedIdentity;

    public static string? CapturedProof => _capturedProof;

    public sealed record Verdict(
        bool IsTestOrigin,
        bool Armed,
        string? RunId,
        IReadOnlyList<string> Problems);

    /// <summary>Every variable a test-origin launch may carry: the markers
    /// and the pipe first, then the four roots this app owns.</summary>
    /// <remarks>
    /// One definition for both halves of the policy: the door and the app
    /// grade with <see cref="Examine"/>, and the updater's pre-<c>MainImpl</c>
    /// gate (<c>TestLaunchSignal</c>) asks <see cref="DeclaresTestOrigin"/>
    /// before it touches per-user state.
    /// </remarks>
    public static readonly string[] OriginVariables =
    {
        ConfigVariable, IdentityVariable, ProofVariable, RunIdVariable, SeamVariable,
        DaemonPipeVariable, StateBaseVariable, DaemonDataVariable, DaemonLogVariable, DaemonBinVariable,
    };

    /// <summary>
    /// The cheap half of <see cref="Examine"/>: whether this environment is a
    /// test-origin launch at all, before any root is resolved or refused.
    /// </summary>
    /// <remarks>
    /// A name list is not this rule. A root override this app owns is test
    /// origin only when it names a tree OUTSIDE the temp anchor (review round
    /// 9, domain seat F1: a dev-identity build honours the overrides without
    /// the marker, so a lone <c>WINTTY_STATE_BASE</c> was a state leak the
    /// policy never looked at), and a portable launch whose base points
    /// inside temp is a real launch. Only WINTTY_* names count: the XDG_*
    /// roots are ambiguous - other programs set them for real launches - so a
    /// lone XDG root stays a real launch here and is graded by the XDG guard,
    /// which refuses a non-temp root under the marker. This decides only
    /// whether the policy applies, and it errs toward applying.
    ///
    /// Round 13, security seat: the updater asked a name list instead, so a
    /// <c>WINTTY_STATE_BASE</c>-only launch was not a test launch to it, and
    /// <c>InstallRootStateMove</c> wrote the installed state tree before the
    /// guard that refuses that shape ran. Both halves now ask this method.
    /// </remarks>
    public static bool DeclaresTestOrigin(
        Func<string, string?> read,
        string? identity = null,
        Func<string, bool>? underTemp = null)
    {
        underTemp ??= IsUnderCanonicalTemp;
        // PRESENCE, not value: every other reader of this variable in the
        // process is presence-based (AppIdentity.StateDirName,
        // AppStateBase.HonorsOverride, the daemon's test_guard, the sessions
        // client's TestMode), and AppIdentity.StateDirName returns an
        // ABSOLUTE temp path, so Path.Combine(knownFolder, it) discards the
        // known folder. A marker valued 0 must therefore be test origin: it
        // is refused loudly by Examine ("not armed") instead of reaching
        // InstallRootStateMove with a temp stateDir and carrying the
        // installed app's real per-user files out of the install root
        // (round 13, security seat HIGH).
        return read(ConfigVariable) is not null
               || NamesRootOutsideTemp(read, underTemp, StateBaseVariable)
               || NamesRootOutsideTemp(read, underTemp, DaemonDataVariable)
               || NamesRootOutsideTemp(read, underTemp, DaemonLogVariable)
               || NamesRootOutsideTemp(read, underTemp, DaemonBinVariable)
               || !string.IsNullOrEmpty(identity ?? _capturedIdentity ?? read(IdentityVariable))
               || !string.IsNullOrEmpty(_capturedProof ?? read(ProofVariable))
               || !string.IsNullOrEmpty(read(SeamVariable))
               || !string.IsNullOrEmpty(read(RunIdVariable))
               || IsTestPipe(read(DaemonPipeVariable));
    }

    /// <summary>
    /// Adjudicate one process's test isolation. <paramref name="read"/> is
    /// the environment source (injected in tests); <paramref name="identity"/>
    /// is the identity after the seam proof capture, if the caller has one;
    /// <paramref name="underTemp"/> decides whether a path is inside the
    /// canonical temp anchor; <paramref name="aumid"/> is the AUMID this
    /// build runs as, when the caller can name it (see below). The returned
    /// problems are stable, ordered strings naming the variable at fault;
    /// empty means the launch may proceed.
    ///
    /// The AUMID is not an environment variable and, at guard time, it is not
    /// yet the process's explicit AUMID either: App.OnLaunched calls
    /// SetCurrentProcessExplicitAppUserModelID after MainImpl returns, so the
    /// process-wide read would be empty here. The app therefore passes the
    /// constant it is about to register (<c>AppIdentity.AumId</c>, compiled
    /// from the tier's pack id) and this check refuses an installed
    /// edition's identity: a build that runs under it repoints the installed
    /// app's toast registration and jump list at itself and accepts the
    /// installed app's activations. The door passes null - it launches an
    /// arbitrary exe and has no build of its own to read an identity from -
    /// so that half of the rule is the app's. A tier may also pass null when
    /// its builds keep one pin identity that no installer ships (oss keeps
    /// com.deblasis.wintty), because a bare id is then not an installed
    /// edition's; the registration-based half of this rule, which holds
    /// without a running instance, lives in scripts/lib/coexist-guard.ps1.
    /// </summary>
    public static Verdict Examine(
        Func<string, string?> read,
        string? identity = null,
        Func<string, bool>? underTemp = null,
        string? aumid = null)
    {
        underTemp ??= IsUnderCanonicalTemp;
        var marker = read(ConfigVariable);
        var runId = read(RunIdVariable);
        var proof = _capturedProof ?? read(ProofVariable);
        var seam = read(SeamVariable);
        var pipe = read(DaemonPipeVariable);
        var effectiveIdentity = identity ?? _capturedIdentity ?? read(IdentityVariable);

        var armed = IsArmed(marker);
        var testOrigin = DeclaresTestOrigin(read, identity, underTemp);

        var problems = new List<string>();
        if (!testOrigin)
        {
            return new Verdict(false, false, runId, problems);
        }

        if (!armed)
        {
            problems.Add($"{ConfigVariable} is not armed: a test-origin launch must set it to 1 (the app then confines config and state to temp)");
        }

        if (!IsRunId(runId))
        {
            problems.Add($"{RunIdVariable} is missing or malformed: a test-origin launch needs a 32-hex run id");
        }

        RefuseRootOutsideTemp(read, problems, underTemp, StateBaseVariable, "state");
        RefuseRootOutsideTemp(read, problems, underTemp, ConfigRootVariable, "config");
        RefuseRootOutsideTemp(read, problems, underTemp, StateRootVariable, "state");
        RefuseRootOutsideTemp(read, problems, underTemp, CacheRootVariable, "cache");

        if (!IsTestPipe(pipe))
        {
            problems.Add($"{DaemonPipeVariable} is missing or not a private test pipe: expected \\\\.\\pipe\\winttyd-test-<32 hex> (a shared daemon is not an isolated launch)");
        }
        else if (IsRunId(runId) && !string.Equals(TestPipeRunId(pipe), runId, StringComparison.Ordinal))
        {
            problems.Add($"{DaemonPipeVariable} names run id '{TestPipeRunId(pipe)}' but {RunIdVariable} is '{runId}': a test launch's daemon pipe must carry its own run id, or it reaches a daemon another launch minted");
        }

        if (!string.IsNullOrEmpty(aumid) && IsInstalledEditionAumid(aumid)
            && !IsArmed(read(AllowInstalledAumidVariable)))
        {
            problems.Add($"the AUMID this build runs as ('{aumid}') is an installed edition's: a test launch must carry a <pack>{PrivateAumIdSuffix} identity, or it repoints the installed app's toast registration and jump list at itself and accepts that app's activations (a harness that verifies that registration itself names {AllowInstalledAumidVariable}=1, and every other check here still applies)");
        }

        RefuseRootOutsideTemp(read, problems, underTemp, DaemonDataVariable, "daemon data");
        RefuseRootOutsideTemp(read, problems, underTemp, DaemonLogVariable, "daemon log");
        RefuseRootOutsideTemp(read, problems, underTemp, DaemonBinVariable, "daemon bin");

        return new Verdict(true, armed, runId, problems);
    }

    /// <summary>A JSON string literal for <paramref name="value"/> without a
    /// serializer: the four strings in a record are a path, a Guid and an ISO
    /// timestamp, so the escape set below covers them and nothing exotic.</summary>
    private static string JsonString(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (var c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ')
                    {
                        sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    /// <summary>
    /// Write the run record under the state base this launch already owns.
    /// The record is a canary, not a lock: it proves the app reached its
    /// private tree and never the installed one. A record naming a different
    /// run is refused rather than overwritten, because that means two runs
    /// share a state base and neither can be trusted; a record naming THIS
    /// run is adopted only when its owner is proven gone (or is this very
    /// process), so a record whose owner evidence cannot be read is refused
    /// and left alone rather than treated as a dead owner's.
    /// </summary>
    public static bool TryWriteRunRecord(string? stateBase, string runId, out string? error)
    {
        if (string.IsNullOrEmpty(stateBase))
        {
            error = $"{StateBaseVariable} is not set: cannot record the run";
            return false;
        }

        try
        {
            Directory.CreateDirectory(stateBase);
            var path = Path.Combine(stateBase, "run.json");

            // One instruction decides who owns one temp tree, and it has to
            // be a single instruction: an adopt-then-recheck pair without a
            // lock lets two launches that read the dead owner both adopt
            // (review round 5, F1). The lock orders only the claim on this
            // base - a per-base lock, not the machine-wide serialisation
            // the charter excludes. A contended lock fails closed: the
            // caller is told another launch is claiming the base.
            using var claim = new FileStream(
                path + ".lock",
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None,
                bufferSize: 1,
                FileOptions.DeleteOnClose);

            var sameRun = false;
            var owner = default(RunOwner);
            if (File.Exists(path))
            {
                // The record is JSON written by this class, so ownership is
                // the runId field, not the file's text: a record for another
                // run that mentions this run id in any other field (or a
                // record that cannot be parsed) must not let two runs share
                // one state base. A record that DOES name this run is only
                // adopted when its owner is PROVEN gone or is this very
                // process: the id is derived from the private pipe, so two
                // launches pointed at one pipe mint the same id, and a live
                // second launch must not share the base with the first.
                // Ownership is pid plus start time, because
                // a pid alone is reused - and both are evidence that has to
                // be READ. A record that names this run and carries no owner
                // block, a pid of the wrong JSON kind, or a start time that
                // does not parse is not a dead owner: it is a record whose
                // owner cannot be checked, and adopting it is how two live
                // launches came to share one base.
                try
                {
                    using var document = JsonDocument.Parse(File.ReadAllText(path));
                    sameRun = NamesThisRun(document.RootElement, runId, out owner);
                }
                catch (JsonException)
                {
                    sameRun = false;
                }

                if (!sameRun)
                {
                    error = $"run record '{path}' names another run id (or is not a run record): a second run cannot share this state base";
                    return false;
                }

                // Adoption needs positive evidence that the base is free: the
                // writer is provably gone, or the record's pid is THIS
                // process - the same run looking at its own record, which is
                // what every launch after the first one in a run is, and
                // refusing it would break re-entry. Every other answer
                // refuses, because "could not check" is not "dead".
                switch (OwnershipOf(owner))
                {
                    // A live owner that is any other process is the second
                    // live launch the record exists to stop.
                    case OwnerState.Alive:
                        error = $"run record '{path}' names this run id, but the launch that wrote it is still running: two live launches cannot share one state base";
                        return false;

                    // The pid is running, but it did not start when the record
                    // says: a reused pid, or a record that is not the writer's
                    // own. Either way the owner cannot be PROVEN gone, and a
                    // guess in the adopting direction is the defect.
                    case OwnerState.Contradictory:
                        error = $"run record '{path}' names this run id, but its pid {owner.Pid} is a live process that started at a different time: the owner cannot be proven gone, so a second launch cannot share this state base";
                        return false;

                    case OwnerState.Unreadable:
                        error = $"run record '{path}' names this run id without readable owner evidence ({UnreadableEvidence(owner)}): a second launch cannot share this state base";
                        return false;
                }
            }

            // The record names THIS launch, first write or adoption alike: a
            // record left naming a dead owner would let a third launch adopt
            // this base while this one still runs, because the dead pid is
            // what it would check (review round 5, F1). Written beside and
            // moved into place, so a reader never sees half a record.
            // No serializer: the shipped exe is published with
            // reflection-based serialization disabled, where a serializer
            // call throws and turns every granted test launch into a refused
            // one (the founder replay caught it on the AOT build). JsonString
            // escapes the four values instead.
            //
            // Publish only the owner evidence this launch HAS.
            // An unreadable start time used to be published as UtcNow, which
            // claims a start minutes after the real one: the next launch's
            // 2 s window then reads the owner as dead and adopts the base
            // while this launch runs. The record now carries the pid and
            // OMITS the time it could not read, which the reader treats as
            // unreadable evidence and refuses - unless the pid is this very
            // process, which proves re-entry without a start time.
            var startedUtc = ProcessStartUtc();
            var json = "{"
                       + "\"runId\":" + JsonString(runId)
                       + ",\"pid\":" + Environment.ProcessId.ToString(CultureInfo.InvariantCulture)
                       + ",\"exe\":" + JsonString(Environment.ProcessPath ?? "unknown")
                       + (startedUtc is { } start
                           ? ",\"startedUtc\":" + JsonString(start.ToString("O", CultureInfo.InvariantCulture))
                           : string.Empty)
                       + "}";
            var staged = path + "." + Guid.NewGuid().ToString("N") + ".staged";
            File.WriteAllText(staged, json, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));

            // Read back before publishing (review round 7). The record is
            // hand-built JSON, and the reader above decides ownership by the
            // runId PROPERTY: a record that does not parse is reported by the
            // NEXT launch as "names another run id (or is not a run record)",
            // which sends the reader after the wrong defect while this run
            // proceeds believing its canary is sound. Parsing these exact
            // bytes here makes a bad writer fail where it wrote. The read-back
            // also re-reads the owner evidence through the reader's own
            // parser, so a record this launch publishes but the next launch
            // would call unreadable fails here instead.
            if (!ReadsBackAsThisRun(staged, runId, startedUtc))
            {
                TryDelete(staged);
                error = $"the run record written under '{stateBase}' does not read back as a JSON record naming this run with the owner evidence it published: not publishing it";
                return false;
            }

            File.Move(staged, path, overwrite: true);
            error = null;
            return true;
        }
        catch (IOException ex) when (ex is not FileNotFoundException)
        {
            // A held claim is another launch in the middle of the same
            // decision, and a sharing violation on the record is that same
            // collision from the other side. Either way this launch cannot
            // prove the base is its own, so it refuses.
            error = $"run record under '{stateBase}' is being claimed by another launch: cannot prove this state base is ours ({ex.Message})";
            return false;
        }
        catch (Exception ex)
        {
            error = $"cannot write the run record under '{stateBase}': {ex.Message}";
            return false;
        }
    }

    /// <summary>
    /// Whether a staged record reads back as a JSON object naming this run
    /// AND carrying the owner evidence this launch meant to publish: this
    /// process's pid, and the start time when one could be read. It parses
    /// the same fields with <see cref="NamesThisRun"/>, the helper the
    /// reconcile of an existing record uses, so a record the next launch
    /// would refuse as "without readable owner evidence" cannot be published
    /// by this one. A parse failure or a different id is a writer bug, never
    /// a caller's.
    /// </summary>
    private static bool ReadsBackAsThisRun(string staged, string runId, DateTimeOffset? startedUtc)
    {
        try
        {
            using var document = JsonDocument.Parse(File.ReadAllBytes(staged));
            if (!NamesThisRun(document.RootElement, runId, out var owner))
            {
                return false;
            }

            if (owner.Pid != Environment.ProcessId)
            {
                return false;
            }

            return startedUtc is { } published
                ? owner.StartedUtc is { } read && read.UtcDateTime == published.UtcDateTime
                : owner.StartedUtc is null;
        }
        catch (JsonException)
        {
            return false;
        }
        catch (IOException)
        {
            return false;
        }
    }

    /// <summary>
    /// The evidence a run record publishes about its owner, as read by
    /// <see cref="NamesThisRun"/>. A field is null when the record does not
    /// carry it in a shape this class can read: absent, of another JSON kind,
    /// or unparsable. Null is "not readable", never "zero" or "now".
    /// </summary>
    private readonly record struct RunOwner(int? Pid, DateTimeOffset? StartedUtc);

    /// <summary>
    /// Whether <paramref name="root"/> is a run record naming
    /// <paramref name="runId"/>, and which owner evidence it carries. The ONE
    /// parser for both sides of the record - the reconcile of a record found
    /// under the state base and the read-back of the bytes about to be
    /// published - so a record the reader would call unreadable can never be
    /// one the writer blessed. Ownership is the runId PROPERTY, never the
    /// file's text: a record for another run that mentions this run id in
    /// another field is not ours.
    /// </summary>
    private static bool NamesThisRun(JsonElement root, string runId, out RunOwner owner)
    {
        owner = default;
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("runId", out var recorded)
            || recorded.ValueKind != JsonValueKind.String
            || !string.Equals(recorded.GetString(), runId, StringComparison.Ordinal))
        {
            return false;
        }

        // A pid written as a JSON string, a float, null or nothing at all is
        // not a pid: it is a record whose owner cannot be looked up.
        int? pid = root.TryGetProperty("pid", out var pidElement)
                   && pidElement.ValueKind == JsonValueKind.Number
                   && pidElement.TryGetInt32(out var parsedPid)
            ? parsedPid
            : null;

        // Same for the start time: absent, null, empty or unparsable is
        // unreadable evidence, and never a reason to call the owner dead.
        // Round-trip only, so a date in the record is the date the writer
        // formatted, not one this process guessed a culture for.
        DateTimeOffset? startedUtc = null;
        if (root.TryGetProperty("startedUtc", out var startedElement)
            && startedElement.ValueKind == JsonValueKind.String
            && DateTimeOffset.TryParse(startedElement.GetString(), CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind, out var parsedStarted))
        {
            startedUtc = parsedStarted;
        }

        owner = new RunOwner(pid, startedUtc);
        return true;
    }

    /// <summary>What a record's owner evidence proves about the launch that
    /// wrote it, or that it proves nothing.</summary>
    private enum OwnerState
    {
        /// <summary>The owner is provably gone (its pid is not a live process).</summary>
        Gone,

        /// <summary>The record's pid is this process: a previous launch of the same process.</summary>
        Ours,

        /// <summary>The pid is a live process that started when the record says.</summary>
        Alive,

        /// <summary>The pid is a live process that started at another time: a reused pid.</summary>
        Contradictory,

        /// <summary>The record carries no owner evidence this class can read.</summary>
        Unreadable,
    }

    /// <summary>
    /// Decide what a record's owner evidence proves. Adopting the base needs
    /// <see cref="OwnerState.Gone"/> (the writer is provably not running) or
    /// <see cref="OwnerState.Ours"/> (re-entry); every other answer refuses,
    /// because "could not check" is not "dead".
    /// </summary>
    private static OwnerState OwnershipOf(RunOwner owner)
    {
        if (owner.Pid is not int pid)
        {
            return OwnerState.Unreadable;
        }

        // This process's pid needs no start time: a previous launch of this
        // very process provably wrote the record, so an unreadable time
        // cannot make it a stranger. Every launch after the first in a run
        // takes this path.
        if (pid == Environment.ProcessId)
        {
            return OwnerState.Ours;
        }

        if (owner.StartedUtc is not DateTimeOffset startedUtc)
        {
            return OwnerState.Unreadable;
        }

        // No process holds pid 0 or a negative one: a record naming one is
        // a record from a launch that is gone.
        if (pid <= 0)
        {
            return OwnerState.Gone;
        }

        try
        {
            using var process = System.Diagnostics.Process.GetProcessById(pid);
            if (process.HasExited)
            {
                return OwnerState.Gone;
            }

            var actual = new DateTimeOffset(process.StartTime.ToUniversalTime(), TimeSpan.Zero);
            return Math.Abs((actual - startedUtc).TotalSeconds) < 2
                ? OwnerState.Alive
                : OwnerState.Contradictory;
        }
        catch (ArgumentException)
        {
            return OwnerState.Gone;
        }
        catch (InvalidOperationException)
        {
            return OwnerState.Gone;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            // The process exists but its start time cannot be read (another
            // user's, or a protected one). The owner is then unknown, not
            // dead: refusing is the loud direction.
            return OwnerState.Unreadable;
        }
    }

    /// <summary>
    /// Which part of the owner evidence a record is missing, for the refusal
    /// that names it: the next launch's reader must be told what it could
    /// not check, not that "something" was wrong.
    /// </summary>
    private static string UnreadableEvidence(RunOwner owner)
    {
        if (owner.Pid is null)
        {
            return "its pid is not a JSON number";
        }

        return "its startedUtc is missing or not a round-trip timestamp";
    }

    /// <summary>
    /// Best-effort removal of a staged file this launch wrote. A failure
    /// leaves the staged name behind, which the next run reports as residue
    /// rather than as a clean tree: the loud direction.
    /// </summary>
    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    /// <summary>
    /// This process's own start time, to the second: what a later launch
    /// compares against, so a reused pid reads as a dead owner rather than
    /// as the launch that wrote the record. Null when the start time cannot
    /// be read at all, and the record then publishes the pid alone, which a
    /// second launch refuses as unreadable evidence. Returning
    /// UtcNow here instead claimed a start minutes after the real one, and
    /// the next launch's 2 s window read a live owner as dead and adopted the
    /// base under it.
    /// </summary>
    private static DateTimeOffset? ProcessStartUtc()
    {
        try
        {
            using var self = System.Diagnostics.Process.GetCurrentProcess();
            return new DateTimeOffset(self.StartTime.ToUniversalTime(), TimeSpan.Zero);
        }
        catch (InvalidOperationException)
        {
            return null;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    /// <summary>
    /// The canonical temp anchor, matching TestConfigGuard.TempAnchor.
    /// Empty when no profile resolves: every check then fails closed.
    /// </summary>
    public static string CanonicalTempAnchor
    {
        get
        {
            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(localAppData)) return string.Empty;
            return Path.Combine(localAppData, "Temp");
        }
    }

    /// <summary>
    /// Containment under <see cref="CanonicalTempAnchor"/> with reparse
    /// points resolved. The plain string comparison this replaces was
    /// bypassable: a directory under the temp anchor that is a junction to
    /// <c>%APPDATA%\Wintty</c> starts with the anchor's text and writes the
    /// installed app's tree. Every existing component from the anchor down is
    /// resolved to its final target; a component that cannot be resolved, or
    /// a final target outside the anchor, fails closed. The anchor itself is
    /// resolved too, because a redirected TEMP is legitimate and the
    /// comparison must be against what the OS would really open.
    /// </summary>
    public static bool IsUnderCanonicalTemp(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        var anchor = CanonicalTempAnchor;
        if (string.IsNullOrEmpty(anchor)) return false;

        try
        {
            var full = Path.GetFullPath(path);
            var root = Path.GetFullPath(anchor)
                .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var realRoot = ResolveExistingPrefix(root);
            var realFull = ResolveExistingPrefix(full);
            if (realRoot is null || realFull is null) return false;
            return realFull.StartsWith(realRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// The final target of every existing component of <paramref name="path"/>,
    /// with non-existent tail components appended unchanged. A component that
    /// exists but cannot be probed makes the whole path unresolvable (null),
    /// so callers fail closed rather than treat "could not check" as "safe".
    /// </summary>
    private static string? ResolveExistingPrefix(string path)
    {
        try
        {
            var root = Path.GetPathRoot(path);
            if (string.IsNullOrEmpty(root)) return null;
            var rest = path.Substring(root.Length)
                .Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar,
                       StringSplitOptions.RemoveEmptyEntries);
            var current = root;
            var tailStart = -1;
            for (var i = 0; i < rest.Length; i++)
            {
                var next = Path.Combine(current, rest[i]);
                if (!Directory.Exists(next) && !File.Exists(next))
                {
                    tailStart = i;
                    break;
                }
                var info = new DirectoryInfo(next);
                if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                {
                    var target = info.ResolveLinkTarget(returnFinalTarget: true);
                    if (target is null) return null;
                    next = Path.GetFullPath(target.FullName);
                }
                current = next;
            }
            if (tailStart >= 0)
            {
                for (var i = tailStart; i < rest.Length; i++)
                {
                    current = Path.Combine(current, rest[i]);
                }
            }
            return current;
        }
        catch
        {
            return null;
        }
    }

    public static bool IsArmed(string? marker)
    {
        return !string.IsNullOrEmpty(marker)
               && !marker.Equals("0", StringComparison.OrdinalIgnoreCase)
               && !marker.Equals("false", StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsRunId(string? value) => value is not null && RunIdShape.IsMatch(value);

    public static bool IsTestPipe(string? value) => value is not null && TestPipeShape.IsMatch(value);

    /// <summary>
    /// The run id a test pipe name carries, or null when the value is not a
    /// test pipe. Compared exactly (ordinal): the id is one canonical
    /// lowercase 32-hex string, and the pipe name is minted from it.
    /// </summary>
    public static string? TestPipeRunId(string? value)
    {
        if (value is null) return null;
        var match = TestPipeShape.Match(value);
        return match.Success ? match.Groups[1].Value : null;
    }

    /// <summary>
    /// Whether <paramref name="aumid"/> is an installed edition's shell
    /// identity rather than a private build's. Every installer ships a pack
    /// id without the <c>.Dev</c> suffix that non-release builds carry
    /// (windows/Directory.Build.props, and the identity patch derives the
    /// AUMID from that same pack id), so a bare AUMID is the installed app's.
    /// </summary>
    public static bool IsInstalledEditionAumid(string? aumid)
    {
        return !string.IsNullOrEmpty(aumid)
               && !aumid.EndsWith(PrivateAumIdSuffix, StringComparison.Ordinal);
    }

    /// <summary>
    /// A refusal as the one line the app writes: it leads with the run it
    /// belongs to, so every log line a test launch creates names its run and
    /// a leak found later can be attributed. <paramref name="reason"/> is a
    /// reason found after <see cref="Examine"/> (a record that cannot be
    /// written); the verdict's own problems are used when it is null.
    /// </summary>
    public static string RefusalText(Verdict verdict, string? reason = null)
    {
        var body = string.IsNullOrEmpty(reason) ? string.Join("; ", verdict.Problems) : reason;
        return $"{RunTag(verdict)}: {body}";
    }

    /// <summary>
    /// The line a test-origin launch logs once it is in force. The guard has
    /// proved each of these roots is under temp by then, and the run id in
    /// the line is the one written to the run record.
    /// </summary>
    public static string StartedLine(Verdict verdict)
    {
        return $"test isolation: {RunTag(verdict)} owns its config, state and daemon under temp";
    }

    private static string RunTag(Verdict verdict)
    {
        return IsRunId(verdict.RunId)
            ? $"run {verdict.RunId}"
            : "run id unknown (WINTTY_TEST_RUN_ID is missing or malformed)";
    }

    /// <summary>
    /// Whether an app-owned root override is set to a path outside the temp
    /// anchor. Blank is not evidence (the graded rules below report a missing
    /// root on a launch already classified as test origin), and a path that
    /// cannot be resolved cannot be shown to be inside temp, so it counts as
    /// evidence: the policy then refuses it with a message instead of
    /// ignoring it. Callers pass only names this app owns (WINTTY_*), never
    /// the XDG_* ones another program may set for a real launch.
    /// </summary>
    private static bool NamesRootOutsideTemp(
        Func<string, string?> read,
        Func<string, bool> underTemp,
        string variable)
    {
        var value = read(variable);
        if (string.IsNullOrWhiteSpace(value)) return false;
        try
        {
            return !underTemp(value);
        }
        catch (Exception)
        {
            return true;
        }
    }

    private static void RefuseRootOutsideTemp(
        Func<string, string?> read,
        List<string> problems,
        Func<string, bool> underTemp,
        string variable,
        string what)
    {
        // Required, not optional: the app records the run under the state
        // base and refuses at startup when it is absent, so an absent root
        // would pass the door and fail later with a message about a variable
        // the caller never set. One rule, enforced at the
        // door: name every root, under the anchor.
        var value = read(variable);
        if (string.IsNullOrWhiteSpace(value))
        {
            problems.Add($"{variable} is not set: a test-origin launch must name its own {what} root under {CanonicalTempAnchor}, or the launch has no private tree to write");
            return;
        }

        if (!underTemp(value))
        {
            problems.Add($"{variable} ('{value}') points outside {CanonicalTempAnchor}: a test-origin launch must not use the installed app's {what} tree");
        }
    }
}
