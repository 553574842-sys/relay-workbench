$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$node = (Get-Command node.exe -ErrorAction Stop).Source
if (-not $env:WORKBENCH_CODEX -and -not $env:CODEX_APP_RUNTIME_CLI_PATH) {
    $codex = Get-Command codex.exe -ErrorAction SilentlyContinue
    if ($codex) {
        $env:CODEX_APP_RUNTIME_CLI_PATH = $codex.Source
    } else {
        $desktop = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
        if ($desktop) {
            $candidate = Join-Path $desktop.InstallLocation 'app/resources/codex.exe'
            if (Test-Path -LiteralPath $candidate) { $env:CODEX_APP_RUNTIME_CLI_PATH = $candidate }
        }
    }
}
$port = if ($env:WORKBENCH_PORT) { $env:WORKBENCH_PORT } else { '8739' }
$url = "http://127.0.0.1:$port"
try {
    Invoke-RestMethod "$url/api/projects" -TimeoutSec 2 | Out-Null
} catch {
    $service = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
    $ready = $false
    foreach ($attempt in 1..30) {
        try {
            Invoke-RestMethod "$url/api/projects" -TimeoutSec 1 | Out-Null
            $ready = $true
            break
        } catch {
            if ($service.HasExited) { break }
            Start-Sleep -Milliseconds 150
        }
    }
    if (-not $ready) { throw '工作台服务启动失败。请在该文件夹下运行 node server.mjs 查看错误。' }
}
Start-Process $url
