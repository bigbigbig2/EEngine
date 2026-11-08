param(
  [Parameter(Mandatory = $true)]
  [string]$Oracle,
  [int]$TimeoutMs = 240000,
  [string]$Report
)

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$hostProcess = [Diagnostics.Process]::GetCurrentProcess()
$previousAffinity = $hostProcess.ProcessorAffinity
$previousPriority = $hostProcess.PriorityClass

# Node and its isolated Chrome inherit this process's affinity. A single
# compiler job can still use driver worker threads, so queue credits alone
# cannot bound desktop CPU use. This wrapper bounds tests, not render quality.
try {
  $allowedMask = [long]$previousAffinity
  $testMask = [long]0
  $selectedCpus = 0
  for ($bitIndex = 0; $bitIndex -lt 63 -and $selectedCpus -lt 2; $bitIndex++) {
    $cpuBit = [long]1 -shl $bitIndex
    if (($allowedMask -band $cpuBit) -ne 0) {
      $testMask = $testMask -bor $cpuBit
      $selectedCpus++
    }
  }
  $hostProcess.ProcessorAffinity = [IntPtr]$testMask
  $hostProcess.PriorityClass = 'BelowNormal'
  Push-Location -LiteralPath $workspace
  try {
    if ($Report) {
      & node (Join-Path $PSScriptRoot 'gpu-oracle.mjs') $Oracle --json --timeout $TimeoutMs > $Report
    } else {
      & node (Join-Path $PSScriptRoot 'gpu-oracle.mjs') $Oracle --timeout $TimeoutMs
    }
    $oracleExitCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
} finally {
  $hostProcess.ProcessorAffinity = $previousAffinity
  $hostProcess.PriorityClass = $previousPriority
}

exit $oracleExitCode
