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
    [string] $SourceCommit = '',
    [ValidatePattern('^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-beta\.[1-9][0-9]{0,5})?$')]
    [string] $ReleaseVersion = 'v1.2.0',

    [string] $NodeLicensePath = '',
    [string] $UsagebarExecutable = '',
    [string] $UsagebarLicensePath = ''
)

$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
function Get-RelaySourceVersion {
    $revision = git -C $source rev-parse HEAD 2>$null
    if ($LASTEXITCODE -ne 0) {
        if ($SourceCommit) { throw 'Cannot verify source commit.' }
        return 'local'
    }
    $changes = git -C $source status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0) { throw 'Cannot verify working tree.' }
    if ($SourceCommit -and ($revision -ne $SourceCommit -or $changes)) {
        throw 'The requested release needs a clean checkout at the exact source commit.'
    }
    if ($changes) { return "$revision+local" }
    return $revision
}
$sourceVersion = Get-RelaySourceVersion
if ($ReleaseVersion -cne $ReleaseVersion.ToLowerInvariant()) { throw 'Use lowercase release tags.' }
$beta = $ReleaseVersion.Contains('-beta.')
if ($beta -and (!$SourceCommit -or $ExistingDataDirectory -or $UsagebarExecutable)) { throw 'Beta builds require clean public inputs and no local tools.' }
$versionParts = $ReleaseVersion.Substring(1).Replace('-beta.', '.').Split('.')
if ($versionParts.Count -eq 3) { $versionParts += '0' }
foreach ($part in $versionParts) { if ([int]$part -gt 65534) { throw 'Invalid Windows version component.' } }
$fileVersion = $versionParts -join '.'
if ($SourceCommit -and $ExistingDataDirectory) { throw 'Public builds must not embed a local data directory.' }
if ($SourceCommit -and $SourceCommit -cnotmatch '^[0-9a-f]{40}$') { throw 'Expected a full commit ID.' }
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
    foreach ($dependency in '@xterm', 'node-pty', 'node-addon-api', 'playwright-core') {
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
    foreach ($notice in 'LICENSE','THIRD_PARTY_NOTICES.md') {
        Copy-Item -LiteralPath (Join-Path $source $notice) -Destination $app
    }
    Copy-Item -LiteralPath (Join-Path $source 'index.html') -Destination $app
    Copy-Item -LiteralPath (Join-Path $source 'assets') -Destination $app -Recurse
    if ($beta) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'beta-install.mjs') -Destination $app
        [IO.File]::WriteAllText((Join-Path $app 'beta-version.txt'), $ReleaseVersion)
    }
    Get-ChildItem -LiteralPath $source -File -Filter '*.mjs' |
        Where-Object Name -NotLike '*.test.mjs' |
        Copy-Item -Destination $app

    if ((Get-RelaySourceVersion) -ne $sourceVersion) { throw 'Source changed during build.' }
    $archive = Join-Path $build 'bundle.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $archive)
    $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    $dataPath = ConvertTo-Json -InputObject $ExistingDataDirectory -Compress
    $info = Join-Path $build 'BuildInfo.cs'
    @"
[assembly: System.Reflection.AssemblyVersion("$fileVersion")]
[assembly: System.Reflection.AssemblyFileVersion("$fileVersion")]
[assembly: System.Reflection.AssemblyInformationalVersion("$ReleaseVersion")]
internal static class BuildInfo
{
    internal const string SourceVersion = "$sourceVersion";
    internal const string ReleaseVersion = "$ReleaseVersion";
    internal const string BundleHash = "$hash";
    internal const string ExistingDataDirectory = $dataPath;
}
"@ | Set-Content -LiteralPath $info -Encoding UTF8

    $launcher = Join-Path $PSScriptRoot 'Launcher.cs'
    $window = Join-Path $PSScriptRoot 'DesktopWindow.cs'
    $layout = Join-Path $PSScriptRoot 'DesktopLayout.cs'
    $manifest = Join-Path $build 'RelayWorkbench.manifest'
    $xml = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'RelayWorkbench.manifest'))
    [IO.File]::WriteAllText($manifest, $xml.Replace('version="1.1.0.0"', ('version="' + $fileVersion + '"')))
    $icon = Join-Path $PSScriptRoot 'relay-workbench.ico'
    $references = $sdkAssemblies | ForEach-Object { '/reference:' + (Join-Path $desktop $_) }
    $compiled = Join-Path $build 'RelayWorkbench.exe'
    & $compiler /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
        "/reference:$compression" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:Microsoft.CSharp.dll `
        $references "/win32manifest:$manifest" "/win32icon:$icon" "/resource:$archive,WorkbenchBundle" "/out:$compiled" $launcher $window $layout $info
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile Relay Workbench.' }

    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $OutputPath) -Force
    Move-Item -LiteralPath $compiled -Destination $OutputPath -Force
    if ((Get-RelaySourceVersion) -ne $sourceVersion) { throw 'Source changed during compilation.' }
    if ($SourceCommit) {
        $manifestPath = Join-Path (Split-Path -Parent $OutputPath) 'release.json'
        $release = [ordered]@{
            schema = 1
            platform = 'win-x64'
            version = $ReleaseVersion
            commit = $SourceCommit
            bundle = $hash
            sha256 = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
            portable = $true
        }
        [IO.File]::WriteAllText($manifestPath, ($release | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    }
    Get-Item -LiteralPath $OutputPath
} finally {
    $resolved = (Resolve-Path -LiteralPath $build).ProviderPath
    $prefix = (Join-Path $temp 'relay-workbench-build-')
    if ($resolved.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
