# seam-launch from PowerShell: the one door every seam launch goes through.
# Dot-sourced by a tier tree's windows/scripts/lib/seam-client.ps1
# (Start-SeamSession) and by the release harness's app launcher
# (Start-AppUnderTest), so both start the app the same way.
#
# The tool is built from a copy of its sources (by default the directory
# this file sits in; -LauncherSource names another), on demand, into a
# per-user cache keyed by a hash of those sources and of this build recipe:
#
#   %LOCALAPPDATA%\seam-launch\<hash>\  (override: WINTTY_SEAM_LAUNCH_CACHE;
#   a relative override is taken against the caller's $PWD, once)
#
# so identical sources (every tier tree, and the release harness's own
# copy) share one build, a changed source rebuilds without trusting mtimes
# (materialise backdates them), and no bin/ or obj/ ever lands in a tree.
# The build ignores any Directory.Build.* above the sources, and runs in the
# sources' own directory, so the caller's global.json never picks the SDK;
# the global.json above the sources (a tier tree's SDK floor) does, and
# built.json records the SDK that answered. The tool carries no global.json
# of its own, so the tree keeps one SDK floor. The key covers the sources,
# not the SDK: the first copy of a hash to build decides its SDK, which is
# recorded rather than keyed. A machine-wide named mutex
# per hash keeps two harnesses (in any logon session) from building the
# same one at once. It is one small project, which needs no build lane.
#
# Invoke-SeamLaunch runs it and hands back the new process SUSPENDED, with
# its process and thread handles duplicated into this process and, given
# -JobHandle, already inside the caller's job (so a harness that dies
# mid-handoff takes it with it). The caller owns what it always owned: the
# power-throttle opt-out, opening the Process, the resume, the desktop.
#
# One process can load two copies of this file (a harness's own, then a
# tier tree's through seam-client.ps1), and the later dot-source redefines
# every name. A caller that captured ${function:Invoke-SeamLaunch} from its
# copy must still build and run THAT copy's tool, so Invoke-SeamLaunch
# carries everything it calls in its own body: the source hash, the built
# check and the build are functions defined inside it, found before any
# name the caller's scope holds, and the cleanup type is held as a value.
# Get-SeamLaunchSourceHash and Get-SeamLaunchExe are that same code, reached
# through Invoke-SeamLaunch, so there is one copy of it.

function Invoke-SeamLaunch {
    [CmdletBinding(DefaultParameterSetName = 'Launch')]
    param(
        [Parameter(Mandatory, ParameterSetName = 'Launch')][string]$FilePath,
        [string[]]$ArgumentList = @(),
        [string]$WorkingDirectory = '',
        [string]$Desktop = '',
        [hashtable]$Set = @{},
        # The caller's job object handle: seam-launch puts the child in it
        # before handing anything back.
        [long]$JobHandle = 0,
        # Which copy of the tool to build and run; a caller binds its own.
        [ValidateNotNullOrEmpty()][string]$LauncherSource = $PSScriptRoot,
        # Not a launch: only the build key, or only the built exe, of
        # -LauncherSource. What Get-SeamLaunchSourceHash and
        # Get-SeamLaunchExe return.
        [Parameter(Mandatory, ParameterSetName = 'Helper', DontShow)]
        [ValidateSet('SourceHash', 'Exe')][string]$HelperOnly
    )

    # The recipe is part of the build key: bump it whenever the build below
    # changes what a hash produces, or the walk changes what it covers.
    $recipe = 'recipe 7: Release, locked restore, no Directory.Build.*, -o bin, built from the source directory, the whole source tree with hidden files and the two Directory.Build.* cut files, top-level exclusions only'

    function Get-OwnSourceHash([string]$SourceDir) {
        # Every file the build compiles AND every file that decides HOW it
        # builds, from the WHOLE tree: the SDK globs **/*.cs, so a source in
        # a subfolder is a source like a top-level one, named here by its
        # path inside the tree (forward slashes, so a Windows and a Unix
        # checkout agree). The glob takes files and folders with the Hidden
        # attribute too, so the walk does (-Force). A folder whose name
        # starts with a dot is walked as well, although the SDK's default
        # excludes leave such folders out of the compile: a source there can
        # only cost a needless rebuild, never a stale build. Left out are
        # exactly the folders the compile leaves out, and only where it
        # leaves them out: as the FIRST segment of the path. The csproj
        # removes seam-launch.tests\**, and the SDK's default excludes are
        # the project's own bin\ and obj\; a bin/ or obj/ deeper down is
        # compiled like any other folder, so it is hashed like one. The two
        # Directory.Build.* cut files are named by name, not by extension:
        # they carry no .cs/.csproj/.json suffix but they exist to decide
        # the project's properties, so an edit to one is a different build
        # (round 9, L1 - the walk missed them and served the cached exe).
        # The proof source is linked from outside this tree, so a walk of the
        # tree can never reach it: it is added by name.
        $root = [IO.Path]::GetFullPath($SourceDir).TrimEnd('\', '/')
        $byName = @{}
        $sources = Get-ChildItem -LiteralPath $root -Recurse -File -Force | Where-Object {
            $_.Extension -in '.cs', '.csproj', '.json' -or
                $_.Name -in 'Directory.Build.props', 'Directory.Build.targets'
        }
        foreach ($f in $sources) {
            $rel = $f.FullName.Substring($root.Length).TrimStart('\', '/') -replace '\\', '/'
            if (($rel -split '/', 2)[0] -in 'seam-launch.tests', 'bin', 'obj') { continue }
            $byName[$rel] = $f.FullName
        }
        # The two linked sources sit outside this tree, so a walk of it never
        # reaches them: a policy change in TestIsolation.cs would otherwise
        # keep the cached launcher from an earlier build, and the door would
        # be judging with the rules it was compiled with. Named here like the
        # proof, which the walk cannot reach for the same reason.
        $byName['../../Ghostty/Testing/SeamLaunchProof.cs'] = Join-Path $root '..\..\Ghostty\Testing\SeamLaunchProof.cs'
        $byName['../../Ghostty.Core/Testing/TestIsolation.cs'] = Join-Path $root '..\..\Ghostty.Core\Testing\TestIsolation.cs'
        $names = [string[]]@($byName.Keys)
        [Array]::Sort($names, [StringComparer]::Ordinal)
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $head = [Text.Encoding]::UTF8.GetBytes("seam-launch $recipe`n")
            [void]$sha.TransformBlock($head, 0, $head.Length, $null, 0)
            foreach ($name in $names) {
                $bytes = [Text.Encoding]::UTF8.GetBytes($name + "`n")
                [void]$sha.TransformBlock($bytes, 0, $bytes.Length, $null, 0)
                # Line endings normalised: a CRLF checkout and an LF one are
                # the same source.
                $text = [IO.File]::ReadAllText($byName[$name]) -replace "`r`n", "`n"
                $bytes = [Text.Encoding]::UTF8.GetBytes($text)
                [void]$sha.TransformBlock($bytes, 0, $bytes.Length, $null, 0)
            }
            [void]$sha.TransformFinalBlock([byte[]]::new(0), 0, 0)
            return ([BitConverter]::ToString($sha.Hash) -replace '-', '').Substring(0, 16).ToLowerInvariant()
        }
        finally { $sha.Dispose() }
    }

    function Test-OwnBuilt([string]$Out) {
        foreach ($leaf in 'bin\seam-launch.exe', 'bin\seam-launch.dll', 'built.json') {
            if (-not (Test-Path -LiteralPath (Join-Path $Out $leaf))) { return $false }
        }
        return $true
    }

    # $CacheRoot is absolute (resolved once, below): the build runs from the
    # source directory, where a relative root would name another place.
    function Get-OwnLauncher([string]$SourceDir, [string]$CacheRoot) {
        $hash = Get-OwnSourceHash $SourceDir
        $out = Join-Path $CacheRoot $hash
        $exe = Join-Path $out 'bin\seam-launch.exe'
        if (Test-OwnBuilt $out) { return $exe }

        # The exact .NET SDK pin: the build below runs from $SourceDir (it
        # is pushed to it), so the SDK is the one $SourceDir's nearest
        # global.json resolves - inside a materialised tier that is the
        # tier's own floor. Gating is bound to the TIER TREE, never to the
        # repo: a materialised tier carries windows\Ghostty\Ghostty.csproj
        # at its root, and the walk-up from the source looks for that
        # marker - so a scratch copy of the tool (the helper harness builds
        # from one, with a stub dotnet) and the repo's own overlay source
        # build ungated, as they always did. The pin-file walk-up below it
        # only FINDS the lib. Past the cache check, because a cached build
        # resolves no SDK (built.json records the one that did), and before
        # the build.
        $tierTree = $SourceDir
        while ($tierTree -and -not (Test-Path -LiteralPath (Join-Path $tierTree 'windows\Ghostty\Ghostty.csproj'))) {
            $parent = Split-Path -Parent $tierTree
            if (-not $parent -or $parent -eq $tierTree) { $tierTree = $null } else { $tierTree = $parent }
        }
        if ($tierTree) {
            $pinRoot = $tierTree
            while ($pinRoot -and -not (Test-Path -LiteralPath (Join-Path $pinRoot 'builds\_common\sdk-pin.txt'))) {
                $parent = Split-Path -Parent $pinRoot
                if (-not $parent -or $parent -eq $pinRoot) { $pinRoot = $null } else { $pinRoot = $parent }
            }
            if (-not $pinRoot) {
                throw "seam-launch: no builds/_common/sdk-pin.txt above $SourceDir; the SDK pin gate cannot run"
            }
            . (Join-Path $pinRoot 'scripts\lib\sdk-pin.ps1')
            Assert-TierSdk -Tree $SourceDir
        }

        # One bound for the whole wait, five minutes. A whole number of
        # seconds from 1 to 300 in WINTTY_SEAM_LAUNCH_BUILD_WAIT_SECONDS
        # shortens it, so a test can reach the timeout without waiting five
        # minutes; anything else (not a number, 0, more than 300) leaves the
        # five minutes, so the variable can never lengthen the wait.
        $bound = [TimeSpan]::FromMinutes(5)
        $boundSeconds = 0
        if ([int]::TryParse("$env:WINTTY_SEAM_LAUNCH_BUILD_WAIT_SECONDS", [ref]$boundSeconds) -and
            $boundSeconds -ge 1 -and $boundSeconds -le $bound.TotalSeconds) {
            $bound = [TimeSpan]::FromSeconds($boundSeconds)
        }
        $until = [DateTime]::UtcNow + $bound
        $name = "Global\wintty-seam-launch-$hash"
        Write-Verbose "seam-launch: $hash is not built in $out; waiting up to $([int]$bound.TotalSeconds) s for its build mutex"

        # A mutex another harness created elevated carries an admin-only
        # DACL, and opening it from an unelevated one is refused. That
        # harness is most likely building this very hash, so this side polls
        # the built check. It also tries the open again on every pass: a
        # holder that exits without building takes its mutex with it, and
        # the next open succeeds and takes the normal path below, which
        # builds the entry (or rebuilds a dead one) itself.
        $mutex = $null
        $refused = $false
        while (-not $mutex) {
            try { $mutex = [System.Threading.Mutex]::new($false, $name) }
            catch [System.UnauthorizedAccessException] {
                $refused = $true
                if (Test-OwnBuilt $out) { return $exe }
                if ([DateTime]::UtcNow -ge $until) {
                    throw "seam-launch: the $hash build mutex could not be opened by this harness (another one created it with a DACL that refuses this one) for $([int]$bound.TotalSeconds) s, it was still refused at the end, and no build of $hash appeared in $out"
                }
                Start-Sleep -Milliseconds 500
            }
        }
        $held = $false
        try {
            # Waited for in slices of at most half a second, never in one
            # call: a stop request (Ctrl+C, PowerShell.Stop) is honoured only
            # between statements, so one long WaitOne would hold it off for
            # the whole bound. A mutex its holder abandoned (it died holding
            # it) is ours from that wait on; the half-written entry it may
            # have left is removed and rebuilt below.
            while ($true) {
                $left = $until - [DateTime]::UtcNow
                if ($left -lt [TimeSpan]::Zero) { $left = [TimeSpan]::Zero }
                $slice = if ($left -gt [TimeSpan]::FromMilliseconds(500)) { [TimeSpan]::FromMilliseconds(500) } else { $left }
                try { $held = $mutex.WaitOne($slice) }
                catch [System.Threading.AbandonedMutexException] { $held = $true }
                if ($held -or $left -le [TimeSpan]::Zero) { break }
            }
            if (-not $held) {
                $before = if ($refused) { ' (it could not be opened at first: another harness created it with a DACL that refused this one)' } else { '' }
                throw "seam-launch: the $hash build mutex was held by another harness for the whole $([int]$bound.TotalSeconds) s wait$before"
            }
            if (Test-OwnBuilt $out) { return $exe }

            # A half-written entry (a build that died) is rebuilt from scratch.
            if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Recurse -Force }
            New-Item -ItemType Directory -Force -Path $out | Out-Null
            $log = Join-Path $out 'build.log'
            $project = Join-Path $SourceDir 'seam-launch.csproj'
            $sdk = $null
            $code = $null
            # Saved before the try, changed only inside it: a stop that lands
            # anywhere from the first change on still runs the finally, which
            # puts back exactly what was changed.
            #
            # The location goes on a stack of this build's own, never the
            # caller's default one, and the finally pops it only if it holds
            # an entry. No flag set after the push could say the same thing:
            # a Push-Location that fails (a source directory that does not
            # exist) still pushes the current location before it throws, and
            # a stop can land after the push and before the next statement.
            # Either way the entry is there, so the pop happens, and it puts
            # the caller back where it stood; with no entry (a push that threw
            # before it pushed), nothing moved, and asking an empty stack is
            # not an error.
            $savedReuse = $env:MSBUILDDISABLENODEREUSE
            $stackName = "seam-launch-$([guid]::NewGuid().ToString('N'))"
            try {
                $env:MSBUILDDISABLENODEREUSE = '1'
                # dotnet picks its SDK from the global.json nearest the
                # directory it runs in. Run from the sources, not from
                # wherever the caller stands, and record the SDK that
                # answered there.
                Push-Location -LiteralPath $SourceDir -StackName $stackName -ErrorAction Stop
                $sdk = (& dotnet --version 2>$null) -join ' '
                if ($LASTEXITCODE -ne 0 -or -not $sdk.Trim()) { $sdk = $null } else { $sdk = $sdk.Trim() }
                # -o puts the exe where this resolves it; the artifacts path
                # takes obj/ out of the source tree; the Directory.Build.*
                # switches keep a tier tree's build props out, so the hash
                # names one build. Locked restore: the committed lock file is
                # the project's graph.
                #
                # The output is captured and written by .NET, not with a
                # PowerShell redirection: a redirection reads its target as a
                # wildcard path, so a cache root with [ or ] in it, or one
                # starting with \\?\, would fail here with no log at all.
                $output = & dotnet build $project -c Release -nologo -v:minimal "-p:RestoreLockedMode=true" `
                    "-p:ImportDirectoryBuildProps=false" "-p:ImportDirectoryBuildTargets=false" `
                    --artifacts-path (Join-Path $out 'artifacts') -o (Join-Path $out 'bin') 2>&1
                $code = $LASTEXITCODE
                [IO.File]::WriteAllLines($log, [string[]]@($output))
            }
            finally {
                # The variable first: putting the location back can fail (the
                # caller's directory was removed during the build), and that
                # failure must neither leave the variable changed nor replace
                # the build's own error, so it is reported and not thrown.
                $env:MSBUILDDISABLENODEREUSE = $savedReuse
                if (Get-Location -StackName $stackName -ErrorAction Ignore) { Pop-Location -StackName $stackName -ErrorAction Continue }
            }
            if ($code -ne 0 -or -not (Test-Path -LiteralPath $exe) -or -not (Test-Path -LiteralPath (Join-Path $out 'bin\seam-launch.dll'))) {
                $tail = (Get-Content -LiteralPath $log -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
                throw "seam-launch: building $project failed (exit $code); log $log`n$tail"
            }
            [ordered]@{ hash = $hash; source = $SourceDir; recipe = $recipe; sdk = $sdk; at =(Get-Date).ToUniversalTime().ToString('o') } |
                ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out 'built.json') -Encoding utf8NoBOM
            return $exe
        }
        finally {
            if ($held) { $mutex.ReleaseMutex() }
            $mutex.Dispose()
        }
    }

    # Resolved once, against the caller's $PWD, and that one absolute path is
    # what is hashed, what dotnet builds and what built.json records. A
    # relative path left as it is means two places: the hash resolves it
    # against the process directory, dotnet against $PWD, and the cache
    # would keep one copy's build under the other copy's key.
    try { $LauncherSource = $PSCmdlet.SessionState.Path.GetUnresolvedProviderPathFromPSPath($LauncherSource) }
    catch { throw "seam-launch: cannot resolve -LauncherSource '$LauncherSource' from $($PWD.Path): $($_.Exception.Message)" }
    # A path resolved against a location in another provider (Env:, HKCU:)
    # comes back as that provider's path, not a file-system one: refused
    # here, before anything is hashed or built from it.
    if (-not [IO.Path]::IsPathFullyQualified($LauncherSource)) {
        throw "seam-launch: -LauncherSource '$LauncherSource' is not a file-system path (resolved from $($PWD.Path))"
    }

    if ($PSCmdlet.ParameterSetName -eq 'Helper' -and $HelperOnly -eq 'SourceHash') { return Get-OwnSourceHash $LauncherSource }

    # The cache root the same way, before anything uses it: the build runs
    # from the source directory, so a relative WINTTY_SEAM_LAUNCH_CACHE left
    # as it is would name one place to the checks made here and another to
    # the build, which would write into the source tree. Read inside the
    # try, so a machine with neither variable gets this refusal too.
    $cacheRoot = $null
    try {
        $cacheRoot = if ($env:WINTTY_SEAM_LAUNCH_CACHE) { $env:WINTTY_SEAM_LAUNCH_CACHE } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'seam-launch' } else { throw 'neither WINTTY_SEAM_LAUNCH_CACHE nor LOCALAPPDATA is set' }
        $cacheRoot = $PSCmdlet.SessionState.Path.GetUnresolvedProviderPathFromPSPath($cacheRoot)
    }
    catch { throw "seam-launch: cannot resolve the cache root '$cacheRoot' (WINTTY_SEAM_LAUNCH_CACHE, or LOCALAPPDATA) from $($PWD.Path): $($_.Exception.Message)" }
    # A root resolved in another provider (a registry path, or a relative
    # one read while $PWD is in Env: or HKCU:) is not a place to build in:
    # the build would create keys, or write into the source tree it runs
    # from. Only a fully qualified file-system path goes on.
    if (-not [IO.Path]::IsPathFullyQualified($cacheRoot)) {
        throw "seam-launch: the cache root '$cacheRoot' is not a file-system path (WINTTY_SEAM_LAUNCH_CACHE, or LOCALAPPDATA, resolved from $($PWD.Path))"
    }
    # A device path (\\?\ or \\.\) is fully qualified, but MSBuild cannot
    # import from under one: the build would fail, and every later launch
    # would remove the entry and fail again. Refused here instead, with the
    # plain form to use.
    if ($cacheRoot -match '^[\\/]{2}[?.][\\/]') {
        throw "seam-launch: the cache root '$cacheRoot' is a device path (\\?\ or \\.\), which the launcher's build cannot use: set WINTTY_SEAM_LAUNCH_CACHE to the plain path (C:\... or \\server\share\...)"
    }

    if ($PSCmdlet.ParameterSetName -eq 'Helper') { return Get-OwnLauncher $LauncherSource $cacheRoot }

    # Local, not $script: - a caller in another script scope (StrictMode on)
    # must still read the real reason. Exit 3's entry is
    # Program.NoIdentityMessage without its "seam-launch: " prefix, word for
    # word: Start-SeamSession supplies an identity only to a harness run from
    # inside a tier tree, so every other caller is told to set one itself.
    # Exit 64's names the relative-path refusal, because a caller that reads
    # only the meaning needs to know the paths are this end's job.
    $meaning = @{
        3  = 'no WINTTY_TEST_IDENTITY: a harness run from inside a tier tree gets one from Start-SeamSession; any other caller sets it, for example with Invoke-WithTestIdentity in the release harness'
        4  = 'the identity is malformed'
        5  = 'CreateProcessW failed'
        6  = 'handing the new process back to this harness failed; seam-launch terminated it'
        7  = "putting the new process in this harness's job failed; seam-launch terminated it"
        8  = 'refused before CreateProcessW: the merged environment did not describe a complete isolated run (identity, run id and pipe must agree, and every test root must sit under the temp anchor), or the exe carries an installed edition AUMID'
        64 = 'usage: seam-launch refuses a relative exe or --cwd (the paths are resolved here), an unknown option, or a missing argument'
    }
    # What a relative path meant to Start-Process: relative to the caller's
    # $PWD. A path this resolves to something that is not a file path (the
    # location is a provider other than the file system) goes on as it is,
    # and seam-launch refuses it (exit 64) rather than resolving it against
    # its own directory, where it would quietly start another exe or run in
    # another directory. A path this cannot resolve at all (a drive that
    # does not exist) never reaches seam-launch: it is refused here.
    try { $FilePath = $PSCmdlet.SessionState.Path.GetUnresolvedProviderPathFromPSPath($FilePath) }
    catch { throw "seam-launch: cannot resolve -FilePath '$FilePath' from $($PWD.Path): $($_.Exception.Message)" }
    if ($WorkingDirectory) {
        try { $WorkingDirectory = $PSCmdlet.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WorkingDirectory) }
        catch { throw "seam-launch: cannot resolve -WorkingDirectory '$WorkingDirectory' from $($PWD.Path): $($_.Exception.Message)" }
    }
    # The cleanup in the finally below runs while a pipeline is stopping,
    # where a cmdlet call throws again (Stop-Process), so it is plain .NET:
    # end the child through the process handle seam-launch printed (never a
    # pid the OS may have reused since) and close both handles. The type is
    # held here as a value, not named at cleanup time. Its name carries its
    # shape: one process may hold a type an older copy of this file added,
    # and Add-Type cannot replace it, so a change to the shape takes a new
    # name, and a same-named type without End(IntPtr, IntPtr) is refused
    # rather than called.
    $childType = 'SeamLaunchChild2' -as [type]
    if (-not $childType) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SeamLaunchChild2 {
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr h);
    public static void End(IntPtr process, IntPtr thread) {
        if (process != IntPtr.Zero) {
            TerminateProcess(process, 1);
            // TerminateProcess only starts the kill; wait, so the exe is
            // unlocked and the child gone by the time the caller moves on.
            WaitForSingleObject(process, 10000);
        }
        if (thread != IntPtr.Zero) CloseHandle(thread);
        if (process != IntPtr.Zero) CloseHandle(process);
    }
}
'@
        $childType = 'SeamLaunchChild2' -as [type]
    }
    if (-not $childType -or -not $childType.GetMethod('End', [type[]]@([IntPtr], [IntPtr]))) {
        throw 'seam-launch: this process already holds a SeamLaunchChild2 type without End(IntPtr, IntPtr); launch from a fresh PowerShell'
    }
    $launcher = Get-OwnLauncher $LauncherSource $cacheRoot
    $psi = [System.Diagnostics.ProcessStartInfo]::new($launcher)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    foreach ($a in '--parent', "$PID") { $psi.ArgumentList.Add($a) }
    if ($JobHandle -ne 0) { foreach ($a in '--job', "$JobHandle") { $psi.ArgumentList.Add($a) } }
    if ($Desktop) { foreach ($a in '--desktop', $Desktop) { $psi.ArgumentList.Add($a) } }
    if ($WorkingDirectory) { foreach ($a in '--cwd', $WorkingDirectory) { $psi.ArgumentList.Add($a) } }
    foreach ($k in $Set.Keys) { foreach ($a in '--set', "$k=$($Set[$k])") { $psi.ArgumentList.Add($a) } }
    $psi.ArgumentList.Add('--')
    $psi.ArgumentList.Add($FilePath)
    foreach ($a in $ArgumentList) { $psi.ArgumentList.Add([string]$a) }

    $p = $null
    $stdout = ''
    $read = $null
    $handedOver = $false
    try {
        # Started inside the try, and the line read asynchronously at once:
        # a stop request can land anywhere from here on, and a blocking
        # ReadToEnd would take the text with it, leaving the finally nothing
        # to end the child by.
        $p = [System.Diagnostics.Process]::Start($psi)
        $read = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        $p.WaitForExit()
        $stdout = $read.GetAwaiter().GetResult()
        $stderr = $errTask.GetAwaiter().GetResult()
        if ($p.ExitCode -ne 0) {
            $why = $meaning[$p.ExitCode]
            throw ("seam-launch refused {0} (exit {1}{2}): {3}" -f $FilePath, $p.ExitCode,
                $(if ($why) { ", $why" } else { '' }), $stderr.Trim())
        }
        $r = $stdout.Trim() | ConvertFrom-Json
        $launched = [pscustomobject]@{
            Pid      = [int]$r.pid
            Tid      = [int]$r.tid
            HProcess = [IntPtr][long]$r.hProcess
            HThread  = [IntPtr][long]$r.hThread
        }
        # A launch that went ahead can still have said something (a
        # WINTTY_TEST_SEAM that is not a token: the app will not open its
        # seam). Before the handover, so a caller that turns warnings into
        # errors still gets the child ended below.
        if ($stderr.Trim()) { Write-Warning $stderr.Trim() }
        $handedOver = $true
        return $launched
    }
    finally {
        # A stop request (Ctrl+C, PowerShell.Stop) runs this block and never
        # catch, and the caller never sees the child. Whatever seam-launch
        # created is ended through the process handle it printed, and the
        # two handles it duplicated into this process are closed: a
        # suspended child nobody resumes would hold the exe locked, and the
        # handles would leak one pair per interrupted launch.
        if (-not $handedOver -and $p) {
            # A stop between the start and the read: the line is still in
            # the pipe, so it is read here.
            if (-not $read) { $read = $p.StandardOutput.ReadToEndAsync() }
            if (-not $read.IsCompleted) { [void]$read.Wait(5000) }
            if ($read.Status -eq [System.Threading.Tasks.TaskStatus]::RanToCompletion) { $stdout = $read.Result }
            $fields = @{}
            if ($stdout) {
                foreach ($m in [regex]::Matches($stdout, '"([A-Za-z]+)"\s*:\s*(-?\d+)')) {
                    $fields[$m.Groups[1].Value] = [long]$m.Groups[2].Value
                }
            }
            # A line carrying a pid is a launch result: seam-launch created
            # this child and handed it to nobody who is still here.
            if ($fields.ContainsKey('pid') -and $fields.ContainsKey('hProcess')) {
                $childType::End([IntPtr]$fields['hProcess'],
                    $(if ($fields.ContainsKey('hThread')) { [IntPtr]$fields['hThread'] } else { [IntPtr]::Zero }))
            }
        }
        if ($p) { $p.Dispose() }
    }
}

# The build key of a copy of the tool's sources (default: this file's).
function Get-SeamLaunchSourceHash([string]$SourceDir = $PSScriptRoot) {
    Invoke-SeamLaunch -HelperOnly SourceHash -LauncherSource $SourceDir
}

# The built seam-launch.exe of a copy of the tool's sources (default: this
# file's), built into the per-user cache first if it is not there yet.
function Get-SeamLaunchExe {
    [CmdletBinding()] param([string]$SourceDir = $PSScriptRoot)
    Invoke-SeamLaunch -HelperOnly Exe -LauncherSource $SourceDir
}
