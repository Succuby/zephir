# Builds Zephir-Setup.exe at the top of the repo folder.
# Needs: Node 22+ installed (its node.exe is bundled), npm, and Windows' own
# C# compiler (.NET Framework 4, present on every Windows 10/11 PC).
# If Zephir.apk exists at the repo top, it is bundled so the server can hand
# it to invitees at /Zephir.apk.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $PSScriptRoot 'build'
$payload = Join-Path $build 'payload'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "C# compiler not found at $csc" }
$nodeExe = (Get-Command node).Source

Write-Host '[1/5] staging files'
if (Test-Path $build) { Remove-Item $build -Recurse -Force }
New-Item -ItemType Directory -Force (Join-Path $payload 'app') | Out-Null
New-Item -ItemType Directory -Force (Join-Path $payload 'node') | Out-Null
foreach ($item in 'server', 'public') { Copy-Item (Join-Path $root $item) (Join-Path $payload "app\$item") -Recurse }
foreach ($file in 'package.json', 'package-lock.json', 'LICENSE') { Copy-Item (Join-Path $root $file) (Join-Path $payload "app\$file") }
Copy-Item $nodeExe (Join-Path $payload 'node\node.exe')
$apk = Join-Path $root 'Zephir.apk'
if (Test-Path $apk) { Copy-Item $apk (Join-Path $payload 'app\Zephir.apk'); Write-Host '      bundled Zephir.apk' } else { Write-Host '      (no Zephir.apk yet - invitees will not get a download button)' }

Write-Host '[2/5] installing production dependencies'
Push-Location (Join-Path $payload 'app')
npm ci --omit=dev --no-fund --no-audit --loglevel=error
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
Pop-Location

$common = @('/nologo', '/optimize+', '/platform:anycpu', "/win32icon:$PSScriptRoot\zephir.ico", "/win32manifest:$PSScriptRoot\app.manifest",
  '/r:System.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll')

Write-Host '[3/5] compiling Zephir.exe (tray launcher)'
& $csc @common /target:winexe "/out:$payload\Zephir.exe" "$PSScriptRoot\Launcher.cs"
if ($LASTEXITCODE -ne 0) { throw 'launcher compile failed' }

Write-Host '[4/5] packing payload'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $build 'payload.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)

Write-Host '[5/5] compiling Zephir-Setup.exe'
$out = Join-Path $root 'Zephir-Setup.exe'
& $csc @common /target:winexe "/out:$out" '/r:System.IO.Compression.dll' '/r:System.IO.Compression.FileSystem.dll' "/resource:$zip,payload.zip" "$PSScriptRoot\Setup.cs"
if ($LASTEXITCODE -ne 0) { throw 'setup compile failed' }

$mb = [math]::Round((Get-Item $out).Length / 1MB, 1)
Write-Host "done: $out ($mb MB)"
