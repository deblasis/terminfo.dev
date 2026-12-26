# Starts one app instance through seam-launch, the way the proof gate demands.
#
# A seam build refuses every seam op unless it was started through seam-launch:
# the gate binds the seam token to the instance's test identity with a proof.
# seam-launch reads WINTTY_TEST_IDENTITY and WINTTY_TEST_SEAM from THIS
# process's environment (they cannot be passed in --set: the tool owns them),
# computes the proof, and creates the child SUSPENDED. This script resumes the
# child, waits for it to exit, and exits with its code.
#
# Called from windows-measurement.yml's wintty launch when wintty_seam is true
# and the asset carries seam-launch/ beside Wintty.exe. The workflow sets the
# environment: the identity, the token and the isolated-run variables.
param(
    [Parameter(Mandatory)][string]$Launcher,
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$AppArgsJson
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) { throw "seam-launch not found: $Launcher" }
$appArgs = @($AppArgsJson | ConvertFrom-Json)
if (-not $appArgs) { throw 'seam-launch launcher: no app arguments given' }

$psi = [System.Diagnostics.ProcessStartInfo]::new($Launcher)
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
foreach ($a in '--parent', "$PID", '--', $Exe) { [void]$psi.ArgumentList.Add([string]$a) }
foreach ($a in $appArgs) { [void]$psi.ArgumentList.Add([string]$a) }

$p = [System.Diagnostics.Process]::Start($psi)
$outTask = $p.StandardOutput.ReadToEndAsync()
$errTask = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
$stdout = $outTask.GetAwaiter().GetResult()
$stderr = $errTask.GetAwaiter().GetResult()
if ($p.ExitCode -ne 0) {
    if ($stderr.Trim()) { [Console]::Error.WriteLine($stderr.Trim()) }
    throw "seam-launch refused $Exe (exit $($p.ExitCode)): $($stderr.Trim())"
}

$r = $stdout.Trim() | ConvertFrom-Json
$hProcess = [IntPtr][long]$r.hProcess
$hThread = [IntPtr][long]$r.hThread

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SeamLaunchResume {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
}
'@

# seam-launch creates the child suspended and never resumes it: the caller
# owns the resume. ResumeThread returns the previous suspend count; 0 means it
# was not suspended, 1 is the clean case for a fresh child.
$prev = [uint32]::MaxValue
for ($i = 0; $i -lt 5; $i++) {
    $prev = [SeamLaunchResume]::ResumeThread($hThread)
    if ($prev -eq [uint32]::MaxValue) { throw "ResumeThread failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
    if ($prev -le 1) { break }
}
if ($prev -gt 1) { throw "seam-launch child thread was still suspended after 5 resumes" }
[void][SeamLaunchResume]::CloseHandle($hThread)
Write-Host "seam-launch started pid $($r.pid)"

# Stay alive for the child and exit with its code. The collect step's timeout
# path stops Wintty by name; this wait then returns.
[void][SeamLaunchResume]::WaitForSingleObject($hProcess, [uint32]::MaxValue)
$code = [uint32]0
[void][SeamLaunchResume]::GetExitCodeProcess($hProcess, [ref]$code)
[void][SeamLaunchResume]::CloseHandle($hProcess)
exit ([int]$code)
