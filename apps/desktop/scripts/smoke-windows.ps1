param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $Exe)) {
  Write-Host "::error::smoke target not found: $Exe"
  exit 2
}
Remove-Item -LiteralPath $OutFile -ErrorAction SilentlyContinue

$proc = Start-Process -FilePath $Exe -ArgumentList "--smoke --smoke-out `"$OutFile`"" -PassThru -Wait
Write-Host "smoke exit code: $($proc.ExitCode)"

if (-not (Test-Path -LiteralPath $OutFile)) {
  Write-Host "::error::smoke output was not written ($OutFile)"
  exit 1
}
$raw = Get-Content -LiteralPath $OutFile -Raw
Write-Host $raw
if ($proc.ExitCode -ne 0) { exit $proc.ExitCode }
if ($raw -notmatch '"ok":true') {
  Write-Host "::error::smoke did not report ok"
  exit 1
}
