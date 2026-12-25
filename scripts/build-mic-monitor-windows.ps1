param([ValidateSet('x64', 'arm64')][string]$Architecture = 'x64', [switch]$TestTools)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$components = @('Microsoft.VisualStudio.Component.VC.Tools.x86.x64')
if ($Architecture -eq 'arm64') { $components += 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' }
$install = & $vswhere -latest -products '*' -requires $components -property installationPath
if (!$install) { throw "Visual Studio C++ build tools for $Architecture and Windows SDK are required." }
$vcvars = Join-Path $install 'VC\Auxiliary\Build\vcvarsall.bat'
$target = if ($Architecture -eq 'arm64') { 'amd64_arm64' } else { 'amd64' }
$out = Join-Path $repo 'bin'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$objects = Join-Path $repo "build\mic-monitor-windows\$Architecture"
New-Item -ItemType Directory -Force -Path $objects | Out-Null
$exe = if ($TestTools) { Join-Path $objects 'mic-monitor-test.exe' } else { Join-Path $out 'mic-monitor.exe' }
$defines = if ($TestTools) { '/DSTENOAI_MONITOR_TEST' } else { '' }
# cmd is needed only to load the MSVC environment; no filesystem mutations run there.
$compile = 'call "{0}" {1} && cl /nologo /std:c++17 /EHsc /W4 /O2 /MT /DUNICODE /D_UNICODE {5} "{2}" /Fo"{3}" /Fe"{4}" /link ole32.lib uuid.lib' -f $vcvars, $target, (Join-Path $repo 'mic-monitor\windows\mic_monitor.cpp'), (Join-Path $objects 'mic-monitor.obj'), $exe, $defines
& $env:ComSpec /d /s /c $compile
if ($LASTEXITCODE -ne 0) { throw "Native helper compilation failed ($LASTEXITCODE)" }
if ($TestTools) {
    $contractExe = Join-Path $objects 'mic-monitor-contract-test.exe'
    $contractCompile = 'call "{0}" {1} && cl /nologo /std:c++17 /EHsc /W4 /O2 /MT /DUNICODE /D_UNICODE "{2}" /Fo"{3}" /Fe"{4}" /link ole32.lib uuid.lib' -f $vcvars, $target, (Join-Path $repo 'mic-monitor\windows\contract.test.cpp'), (Join-Path $objects 'contract-test.obj'), $contractExe
    & $env:ComSpec /d /s /c $contractCompile
    if ($LASTEXITCODE -ne 0) { throw "Native contract test compilation failed ($LASTEXITCODE)" }
    if ($Architecture -eq 'x64' -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
        & $contractExe
        if ($LASTEXITCODE -ne 0) { throw "Native production contract test failed ($LASTEXITCODE)" }
        Write-Output 'Native production allowlist and rediscovery contract passed (no audio devices required).'
    }
}
