param(
  [Parameter(Mandatory=$true)][string]$Script,
  [Parameter(Mandatory=$true)][string]$Output,
  [string[]]$ScriptArguments = @(),
  [int]$TimeoutSeconds = 1200,
  [long]$MemoryLimitBytes = 51539607552,
  [switch]$FactoryOnly
)
$ErrorActionPreference = 'Stop'
$resolvedScript = (Resolve-Path -LiteralPath $Script).Path
$scriptHashAtStart = (Get-FileHash -LiteralPath $resolvedScript -Algorithm SHA256).Hash.ToLowerInvariant()
$resolvedOutput = [IO.Path]::GetFullPath($Output)
New-Item -ItemType Directory -Path $resolvedOutput -Force | Out-Null
if (Test-Path -LiteralPath (Join-Path $resolvedOutput 'resources.json')) { throw 'Refusing to replace previous run; use a new output directory' }
$arguments = @('--background','--factory-startup','--disable-autoexec','--python-use-system-env')
if (-not $FactoryOnly) { $arguments += 'D:\data\opensourceModel\forest\polyhaven_pine_fir_forest.blend' }
$arguments += @('--python-exit-code','1','--python',$resolvedScript,'--','--out',$resolvedOutput)
$arguments += $ScriptArguments
# All arguments are fixed paths/enum identifiers; reject whitespace rather than silently misquote.
foreach($argument in $arguments) { if ($argument -match '[\s"]') { throw "Unsupported whitespace/quote in Blender argument: $argument" } }
$watch = [Diagnostics.Stopwatch]::StartNew()
$startupDirectory = Join-Path $PSScriptRoot 'python-startup'
$previousPythonPath = [Environment]::GetEnvironmentVariable('PYTHONPATH','Process')
try {
  [Environment]::SetEnvironmentVariable('PYTHONPATH',$startupDirectory,'Process')
  $process = Start-Process -FilePath 'D:\blender\blender.exe' -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $resolvedOutput 'run.log') -RedirectStandardError (Join-Path $resolvedOutput 'run.stderr.log')
} finally {
  [Environment]::SetEnvironmentVariable('PYTHONPATH',$previousPythonPath,'Process')
}
$handle = $process.Handle
$privatePeak = 0L
$workingPeak = 0L
$failure = $null
while(-not $process.HasExited) {
  $process.Refresh()
  $privatePeak = [Math]::Max($privatePeak,$process.PrivateMemorySize64)
  $workingPeak = [Math]::Max($workingPeak,$process.WorkingSet64)
  if ($privatePeak -gt $MemoryLimitBytes -or $workingPeak -gt $MemoryLimitBytes) { $failure = 'memory_limit' }
  if ($watch.Elapsed.TotalSeconds -gt $TimeoutSeconds) { $failure = 'timeout' }
  if ($failure) { Stop-Process -Id $process.Id; break }
  Start-Sleep -Milliseconds 500
}
$process.WaitForExit()
$record = [ordered]@{exit_code=$process.ExitCode;failure=$failure;wall_seconds=$watch.Elapsed.TotalSeconds;peak_private_bytes=$privatePeak;peak_working_set_bytes=$workingPeak;memory_limit_bytes=$MemoryLimitBytes;timeout_seconds=$TimeoutSeconds;script_sha256=$scriptHashAtStart;script_sha256_at_exit=(Get-FileHash -LiteralPath $resolvedScript -Algorithm SHA256).Hash.ToLowerInvariant();startup_sha256=(Get-FileHash -LiteralPath (Join-Path $startupDirectory 'sitecustomize.py') -Algorithm SHA256).Hash.ToLowerInvariant();arguments=$arguments;artifact_bytes=(Get-ChildItem -LiteralPath $resolvedOutput -File -Recurse | Measure-Object Length -Sum).Sum}
$record | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $resolvedOutput 'resources.json') -Encoding utf8
$record | ConvertTo-Json -Compress -Depth 6
if ($failure -or $process.ExitCode -ne 0) { throw "Blender job failed: $resolvedOutput ($failure / $($process.ExitCode))" }
