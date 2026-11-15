param(
  [string[]]$Tasks = @('structure', 'full'),
  [string]$Output = 'D:\data\opensourceModel\forest\audit-2026-11-14-independent',
  [string]$ScriptPath,
  [int]$TimeoutSeconds = 600,
  [long]$MemoryLimitBytes = 34359738368
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Path $Output -Force | Out-Null
$auditScript = if ($ScriptPath) { (Resolve-Path -LiteralPath $ScriptPath).Path } else { Join-Path $PSScriptRoot 'audit_v2.py' }
foreach ($task in $Tasks) {
  $scriptHash = (Get-FileHash -LiteralPath $auditScript -Algorithm SHA256).Hash.ToLowerInvariant()
  $parts = $task.Split(':', 2)
  $mode = $parts[0]
  $objectName = if ($parts.Length -gt 1) { $parts[1] } else { 'terrain_main' }
  $name = $task.Replace(':', '-')
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $peakPrivate = 0L
  $peakWorking = 0L
  $failure = $null
  $process = Start-Process -FilePath 'D:\blender\blender.exe' -ArgumentList @(
    '--background', '--factory-startup', '--disable-autoexec',
    'D:\data\opensourceModel\forest\polyhaven_pine_fir_forest.blend',
    '--python-exit-code', '1', '--python', $auditScript,
    '--', '--out', $Output, '--name', $name, '--mode', $mode, '--object', $objectName
  ) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Output "$name.log") -RedirectStandardError (Join-Path $Output "$name.stderr.log") -PassThru
  $handle = $process.Handle
  while (-not $process.HasExited) {
    $process.Refresh()
    $peakPrivate = [Math]::Max($peakPrivate, $process.PrivateMemorySize64)
    $peakWorking = [Math]::Max($peakWorking, $process.WorkingSet64)
    if ($peakPrivate -gt $MemoryLimitBytes -or $peakWorking -gt $MemoryLimitBytes) { $failure = 'memory_limit' }
    if ($watch.Elapsed.TotalSeconds -gt $TimeoutSeconds) { $failure = 'timeout' }
    if ($failure) { Stop-Process -Id $process.Id; break }
    Start-Sleep -Milliseconds 500
  }
  $process.WaitForExit()
  $record = [ordered]@{ task=$task; script_sha256=$scriptHash; exit_code=$process.ExitCode; failure=$failure;
    wall_seconds=$watch.Elapsed.TotalSeconds; peak_private_bytes=$peakPrivate;
    peak_working_set_bytes=$peakWorking; memory_limit_bytes=$MemoryLimitBytes;
    timeout_seconds=$TimeoutSeconds;
    artifact_bytes=(Get-ChildItem -LiteralPath $Output -File | Where-Object Name -Like "$name*" | Measure-Object Length -Sum).Sum }
  $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Output "$name-resources.json") -Encoding utf8
  $record | ConvertTo-Json -Compress | Write-Output
}
