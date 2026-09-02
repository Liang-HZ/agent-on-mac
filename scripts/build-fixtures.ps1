# Compile the Windows test fixtures. Output: bin\aom-*.exe
#
# 这些是**测试专用**的被试应用，不是产品的一部分：
#   aom-fixture.exe  每类控件 × 每种操作，而且自己记录收到了什么
#   aom-hidkey.exe   扮演「用户的硬件」，用 SendInput 发真实输入
# 和 helper 一样用系统自带的 csc.exe 编译，机器上不需要装任何东西。
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
New-Item -ItemType Directory -Force bin | Out-Null

$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
if (-not (Test-Path $csc)) { throw "csc.exe not found — .NET Framework 4.x is required" }

# fixture 是 GUI（/target:winexe，不弹控制台窗口），但它要读 stdin 收控制指令，
# 所以仍然继承调用方的句柄——winexe 只是不 *分配* 新控制台，不影响重定向。
$common = @("/nologo", "/optimize", "/warn:1", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll")
& $csc @common "/target:winexe" "/out:bin\aom-fixture.exe" "test\fixture\FixtureApp.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed on FixtureApp.cs" }

& $csc @common "/target:exe" "/out:bin\aom-hidkey.exe" "test\fixture\hidkey.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed on hidkey.cs" }

foreach ($n in "aom-fixture", "aom-hidkey") {
  $kb = [math]::Round((Get-Item "bin\$n.exe").Length / 1KB)
  Write-Output "built bin\$n.exe (${kb}KB)"
}
