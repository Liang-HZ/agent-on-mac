# Compile the Windows UIA helper. Output: bin\axd.exe
# Zero-install toolchain: uses the csc.exe that ships with .NET Framework 4.8.
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
New-Item -ItemType Directory -Force bin | Out-Null

$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
if (-not (Test-Path $csc)) { throw "csc.exe not found — .NET Framework 4.x is required (preinstalled on Windows 10/11)" }

$gac = Join-Path $env:WINDIR "Microsoft.NET\assembly\GAC_MSIL"
function GacRef([string]$name) {
  $dll = Get-ChildItem (Join-Path $gac $name) -Recurse -Filter "$name.dll" | Select-Object -First 1
  if (-not $dll) { throw "GAC assembly not found: $name" }
  return "/r:`"$($dll.FullName)`""
}

# WPF-family assemblies live only in the GAC; the rest sit in csc's default lib dir.
$refs = @(
  GacRef "UIAutomationClient"
  GacRef "UIAutomationTypes"
  GacRef "WindowsBase"
  "/r:System.Windows.Forms.dll"
  "/r:System.Drawing.dll"
  "/r:System.Web.Extensions.dll"
  "/r:System.Core.dll"
)

# Every helper\*.cs — the helper is split by layer (main / observe / act / input /
# pointer / guard / custody / overlay / capture / prompt / session), all one exe.
$sources = Get-ChildItem (Join-Path $PWD "helper") -Filter *.cs | ForEach-Object { "`"$($_.FullName)`"" }
if (-not $sources) { throw "no helper\*.cs sources found" }

& $csc /nologo /optimize /warn:1 /target:exe /platform:anycpu `
  /out:bin\axd.exe @refs @sources
if ($LASTEXITCODE -ne 0) { throw "csc failed" }
$size = [math]::Round((Get-Item bin\axd.exe).Length / 1KB)
Write-Output "built bin\axd.exe (${size}KB)"
