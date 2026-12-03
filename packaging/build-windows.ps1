param(
    [Parameter(Mandatory)]
    [string] $OutputPath,

    [Parameter(Mandatory)]
    [string] $NodeRoot,

    [Parameter(Mandatory)]
    [string] $DesktopDependencies,

    [Parameter(Mandatory)]
    [string] $WebView2Sdk,

    [string] $ExistingDataDirectory = '',

    [string] $NodeLicensePath = '',
    [string] $UsagebarExecutable = '',
    [string] $UsagebarLicensePath = ''
)

$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$NodeRoot = (Resolve-Path -LiteralPath $NodeRoot).ProviderPath
$OutputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$compression = Join-Path (Split-Path -Parent $compiler) 'System.IO.Compression.dll'
$runtimeFiles = @('node.exe', 'npm.cmd', 'npx.cmd', 'node_modules/npm')
$sdkAssemblies = @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll')
if (-not $NodeLicensePath) { $NodeLicensePath = Join-Path $NodeRoot 'LICENSE' }

if ($ExistingDataDirectory) {
    $ExistingDataDirectory = (Resolve-Path -LiteralPath $ExistingDataDirectory).ProviderPath
    if (-not (Test-Path -LiteralPath (Join-Path $ExistingDataDirectory 'workbench.sqlite') -PathType Leaf)) {
        throw 'ExistingDataDirectory must contain workbench.sqlite.'
    }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
$build = Join-Path $temp ('relay-workbench-build-' + [guid]::NewGuid().ToString('N'))
$payload = Join-Path $build 'payload'
$app = Join-Path $payload 'workbench'
$modules = Join-Path $payload 'node_modules'
$desktop = Join-Path $payload 'desktop'
$null = New-Item -ItemType Directory -Path $app, $modules, $desktop
try {
    foreach ($item in $runtimeFiles) {
        $from = Join-Path $NodeRoot $item
        $destination = Join-Path $payload $item
        Copy-Item -LiteralPath $from -Destination $destination -Recurse
    }
    foreach ($dependency in '@xterm', 'node-pty', 'node-addon-api') {
        Copy-Item -LiteralPath (Join-Path $DesktopDependencies "node_modules/$dependency") -Destination $modules -Recurse
    }
    foreach ($assembly in $sdkAssemblies) {
        Copy-Item -LiteralPath (Join-Path $WebView2Sdk "lib/net462/$assembly") -Destination $desktop
    }
    Copy-Item -LiteralPath (Join-Path $WebView2Sdk 'runtimes/win-x64/native/WebView2Loader.dll') -Destination $desktop
    Copy-Item -LiteralPath (Join-Path $WebView2Sdk 'LICENSE.txt'), (Join-Path $WebView2Sdk 'NOTICE.txt') -Destination $desktop
    if ($UsagebarExecutable) {
        if (-not $UsagebarLicensePath) { throw 'UsagebarLicensePath is required when bundling ai-usagebar.' }
        $tools = Join-Path $payload 'tools'
        $null = New-Item -ItemType Directory -Path $tools
        Copy-Item -LiteralPath $UsagebarExecutable -Destination (Join-Path $tools 'ai-usagebar.exe')
        Copy-Item -LiteralPath $UsagebarLicensePath -Destination (Join-Path $tools 'ai-usagebar-LICENSE.txt')
    }
    Copy-Item -LiteralPath $NodeLicensePath -Destination (Join-Path $payload 'LICENSE')
    Copy-Item -LiteralPath (Join-Path $source 'index.html') -Destination $app
    Copy-Item -LiteralPath (Join-Path $source 'assets') -Destination $app -Recurse
    Get-ChildItem -LiteralPath $source -File -Filter '*.mjs' |
        Where-Object Name -NotLike '*.test.mjs' |
        Copy-Item -Destination $app

    $archive = Join-Path $build 'bundle.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $archive)
    $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    $dataPath = ConvertTo-Json -InputObject $ExistingDataDirectory -Compress
    $info = Join-Path $build 'BuildInfo.cs'
    @"
internal static class BuildInfo
{
    internal const string BundleHash = "$hash";
    internal const string ExistingDataDirectory = $dataPath;
}
"@ | Set-Content -LiteralPath $info -Encoding UTF8

    $launcher = Join-Path $PSScriptRoot 'Launcher.cs'
    $window = Join-Path $PSScriptRoot 'DesktopWindow.cs'
    $manifest = Join-Path $PSScriptRoot 'RelayWorkbench.manifest'
    $references = $sdkAssemblies | ForEach-Object { '/reference:' + (Join-Path $desktop $_) }
    $compiled = Join-Path $build 'RelayWorkbench.exe'
    & $compiler /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
        "/reference:$compression" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll `
        $references "/win32manifest:$manifest" "/resource:$archive,WorkbenchBundle" "/out:$compiled" $launcher $window $info
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile Relay Workbench.' }

    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $OutputPath) -Force
    Move-Item -LiteralPath $compiled -Destination $OutputPath -Force
    Get-Item -LiteralPath $OutputPath
} finally {
    $resolved = (Resolve-Path -LiteralPath $build).ProviderPath
    $prefix = (Join-Path $temp 'relay-workbench-build-')
    if ($resolved.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
