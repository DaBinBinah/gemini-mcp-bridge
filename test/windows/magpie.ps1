# Installs the released Magpie command line on Windows, adds this plugin to it, signs in with
# "local" and sends one chat through Magpie's own gateway (3425) -> plugin -> browser.
param([string]$Work, [string]$Tarball)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $Work 'magpie.exe'
Write-Host "::group::magpie"
& $exe version
Write-Host "::endgroup::"
Write-Host "::group::plugin add"
& $exe plugin add $Tarball
if ($LASTEXITCODE) { throw "plugin add failed: $LASTEXITCODE" }
& $exe plugin list
Write-Host "::endgroup::"
Write-Host "::group::plugin login"
'local' | & $exe plugin login gemini-mcp-bridge --no-open
Write-Host "exit $LASTEXITCODE"
Write-Host "::endgroup::"
& $exe models | Select-String gemini-mcp-bridge
