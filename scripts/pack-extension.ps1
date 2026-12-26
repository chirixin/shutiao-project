param(
    [string]$Output = (Join-Path $env:TEMP 'qq-private-local.zip')
)
$ErrorActionPreference = 'Stop'
$src = Join-Path (Split-Path -Parent $PSScriptRoot) 'extensions\qq-private'
if (-not (Test-Path -LiteralPath $src)) { throw 'extensions\qq-private not found' }
if (Test-Path -LiteralPath $Output) { Remove-Item -LiteralPath $Output -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $Output, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Write-Output ('Wrote ' + $Output)
Write-Output 'Import it from the SurfCore extension page. Generated ZIPs are local build artifacts and must not be committed.'
