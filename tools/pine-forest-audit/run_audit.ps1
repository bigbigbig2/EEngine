param(
  [string]$Mode = 'layout',
  [string[]]$Objects = @('terrain_main'),
  [string]$Output = 'D:\data\opensourceModel\forest\audit-2026-11-13',
  [int]$TimeoutSeconds = 900,
  [long]$MemoryLimitBytes = 42949672960
)
$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path $PSScriptRoot 'evaluate_scene.py'
foreach ($objectName in $Objects) {
  $runName = "$Mode-$objectName"
  $stdoutPath = Join-Path $Output "$runName.log"
  $stderrPath = Join-Path $Output "$runName.stderr.log"
  if (Test-Path -LiteralPath (Join-Path $Output "$runName.json")) {
    Write-Output "Existing result retained: $runName"
    continue
  }
  $start = Get-Date
  $peakWorking = 0L
  $peakPrivate = 0L
  $failure = $null
  $process = Start-Process -FilePath 'D:\blender\blender.exe' -ArgumentList @(
    '--background', '--factory-startup', '--disable-autoexec',
    'D:\data\opensourceModel\forest\polyhaven_pine_fir_forest.blend',
    '--python-exit-code', '1', '--python', $scriptPath,
    '--', '--mode', $Mode, '--object', $objectName, '--out', $Output, '--name', $runName
  ) -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
  while (-not $process.HasExited) {
    $process.Refresh()
    $peakWorking = [Math]::Max($peakWorking, $process.WorkingSet64)
    $peakPrivate = [Math]::Max($peakPrivate, $process.PrivateMemorySize64)
    if ($peakPrivate -gt $MemoryLimitBytes -or $peakWorking -gt $MemoryLimitBytes) {
      $failure = 'memory_limit'
    } elseif (((Get-Date) - $start).TotalSeconds -gt $TimeoutSeconds) {
      $failure = 'timeout'
    }
    if ($failure) {
      Stop-Process -Id $process.Id
      $process.WaitForExit()
      break
    }
    Start-Sleep -Milliseconds 1000
  }
  $process.WaitForExit()
  $record = [ordered]@{
    name = $runName; pid = $process.Id; exit_code = $process.ExitCode
    failure = $failure; wall_seconds = ((Get-Date) - $start).TotalSeconds
    peak_working_set_bytes = $peakWorking; peak_private_bytes = $peakPrivate
    memory_limit_bytes = $MemoryLimitBytes; timeout_seconds = $TimeoutSeconds
    artifact_bytes = (Get-ChildItem -LiteralPath $Output -File | Where-Object Name -Like "$runName*" | Measure-Object Length -Sum).Sum
  }
  $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Output "$runName-resources.json") -Encoding utf8
  $record | ConvertTo-Json -Compress | Write-Output
  if ($failure -or $process.ExitCode -ne 0) { break }
}
