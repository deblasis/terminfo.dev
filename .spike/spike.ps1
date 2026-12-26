# Spike: launch the published Wintty seam build through seam-launch, then
# ask the seam for one read-only op. Runs in Windows PowerShell 7 on a
# GitHub runner. Prints Wintty's reply; the workflow step judges it.
#
# The gate is NOT touched anywhere in this file. seam-launch is built from
# the same sources the app was compiled with (the overlay at the release
# commit), which is the whole point: the proof it stamps is the one the
# published app verifies.

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$app = Join-Path $root 'app'
$src = Join-Path $root 'seam-launch/tools/seam-launch'

# A 32-hex session token, exactly as the release harness mints one. It is the
# pipe's credential: the pipe is named after it and only this user may connect.
$token = -join ((1..32) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })

# The identity descriptor seam-launch insists on: the same schema the release
# harness writes. Nothing here is a secret; it says which run this instance is.
$identity = [ordered]@{
    v        = 1
    scenario = 'terminfo hosted measurement: seam-launch spike'
    owner    = 'deblasis/terminfo.dev'
    role     = 'under-test'
    row      = 'shown'
    tier     = 'oss'
    pin      = 'ab3592a335'
    verdict  = 'pending'
} | ConvertTo-Json -Compress

$exe = Join-Path $app 'Wintty.exe'
$envArgs = @{
    WINTTY_TEST_SEAM       = $token
    WINTTY_TEST_SEAM_INPUT = '1'
    WINTTY_TEST_IDENTITY   = $identity
}

. (Join-Path $src 'seam-launch.ps1')
$child = Invoke-SeamLaunch -FilePath $exe -ArgumentList @('-e', 'cmd.exe', '/c', 'exit') -Set $envArgs -LauncherSource $src

# Invoke-SeamLaunch hands the child over SUSPENDED and never resumes it: the
# caller owns the resume. Close the thread handle once resumed; keep the
# process handle to end the instance by handle, never by a reused pid.
$resume = @'
using System;
using System.Runtime.InteropServices;
public static class SpikeResume {
    [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr h, uint code);
}
'@
Add-Type -TypeDefinition $resume
$prev = [uint32]::MaxValue
$suspended = 1
while ($suspended -lt 3) {
    $prev = [SpikeResume]::ResumeThread($child.HThread)
    if ($prev -eq [uint32]::MaxValue) { throw "ResumeThread failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
    if ($prev -eq 0) { break }
    $suspended++
}
[void][SpikeResume]::CloseHandle($child.HThread)
Write-Host "seam-launch: started pid $($child.Pid), resumed"

# Ask the seam for one read-only op. Pipe: \\.\pipe\wintty-test-seam-<token>,
# one JSON object per line in, one per line out.
$pipeName = "wintty-test-seam-$token"
$reply = $null
$deadline = (Get-Date).AddSeconds(40)
while ((Get-Date) -lt $deadline -and -not $reply) {
    try {
        $client = [System.IO.Pipes.NamedPipeClientStream]::new('.', $pipeName, [System.IO.Pipes.PipeDirection]::InOut)
        $client.Connect(2000)
        $writer = [System.IO.StreamWriter]::new($client, [Text.UTF8Encoding]::new($false))
        $writer.AutoFlush = $true
        $reader = [System.IO.StreamReader]::new($client, [Text.UTF8Encoding]::new($false))
        $writer.WriteLine('{"op":"notification-info"}')
        $writer.Flush()
        $reply = $reader.ReadLine()
        $client.Dispose()
    } catch {
        Start-Sleep -Milliseconds 400
    }
}

if (-not $reply) {
    Write-Host 'SPIKE RESULT: NO REPLY (the seam pipe never answered)'
    $code = 2
} else {
    Write-Host "SPIKE REPLY: $reply"
    $refused = $reply -match 'not started through seam-launch'
    $ok = ($reply | ConvertFrom-Json).ok
    if ($refused) { $code = 3 } elseif ($ok) { $code = 0 } else { $code = 4 }
    Write-Host "SPIKE RESULT: $(if ($refused) { 'REFUSED BY THE GATE' } elseif ($ok) { 'SEAM ANSWERED' } else { 'SEAM ANSWERED WITH AN ERROR' })"
}

[void][SpikeResume]::TerminateProcess($child.HProcess, 0)
[void][SpikeResume]::CloseHandle($child.HProcess)
exit $code
