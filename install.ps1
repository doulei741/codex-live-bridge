$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Install Node.js 20 or later before installing Codex Live Bridge.' }
$version = & $node.Source --version
if ([int]($version.TrimStart('v').Split('.')[0]) -lt 20) { throw 'Codex Live Bridge requires Node.js 20 or later.' }
& $node.Source (Join-Path $PSScriptRoot 'scripts/install-plugin.mjs') @args
exit $LASTEXITCODE
