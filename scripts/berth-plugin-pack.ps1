[CmdletBinding()]
param(
    [string]$StageDir = "",
    [string]$OutDir = "",
    [string]$Stream = "local:mistral",
    [string]$GoOS = "windows",
    [string]$GoArch = "amd64"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (& git rev-parse --show-toplevel).Trim()
if (-not $repoRoot) {
    $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

$manifestPath = Join-Path $repoRoot "berth\berth-plugin.json"
$pagePath = Join-Path $repoRoot "berth\page\index.html"
if (-not (Test-Path $manifestPath)) {
    throw "未找到插件清单: $manifestPath"
}
if (-not (Test-Path $pagePath)) {
    throw "未找到插件页面: $pagePath"
}

if (-not $StageDir) {
    $StageDir = Join-Path $repoRoot "dist\berth-plugin\stage\mistral"
}
if (-not $OutDir) {
    $OutDir = Join-Path $repoRoot "dist\berth-plugin\out"
}

$binDir = Join-Path $StageDir "bin"
$stagePageDir = Join-Path $StageDir "page"
New-Item -ItemType Directory -Force -Path $binDir, $stagePageDir | Out-Null

$prevCgo = $env:CGO_ENABLED
$prevGoOS = $env:GOOS
$prevGoArch = $env:GOARCH
try {
    Push-Location $repoRoot
    $ext = ""
    $guiLdflag = ""
    if ($GoOS -eq "windows") {
        $ext = ".exe"
        $guiLdflag = "-H windowsgui"
        $env:CGO_ENABLED = "0"
    } else {
        $env:CGO_ENABLED = "1"
    }
    $env:GOOS = $GoOS
    $env:GOARCH = $GoArch

    $mistralOut = Join-Path $binDir "mistral$ext"
    $sidecarOut = Join-Path $binDir "mistral-berth-sidecar$ext"

    Write-Host "Building mistral ($GoOS/$GoArch, CGO_ENABLED=$($env:CGO_ENABLED)) -> $mistralOut"
    & go build -trimpath "-ldflags=-s -w $guiLdflag" -o $mistralOut ./cmd/mistral
    if ($LASTEXITCODE -ne 0) {
        throw "构建 cmd/mistral 失败 (exit $LASTEXITCODE)"
    }

    $env:CGO_ENABLED = "0"
    Write-Host "Building mistral-berth-sidecar ($GoOS/$GoArch, CGO_ENABLED=0) -> $sidecarOut"
    & go build -trimpath "-ldflags=-s -w" -o $sidecarOut ./cmd/berth-sidecar
    if ($LASTEXITCODE -ne 0) {
        throw "构建 cmd/berth-sidecar 失败 (exit $LASTEXITCODE)"
    }
} finally {
    Pop-Location
    $env:CGO_ENABLED = $prevCgo
    $env:GOOS = $prevGoOS
    $env:GOARCH = $prevGoArch
}

Copy-Item -Force -Path $manifestPath -Destination (Join-Path $StageDir "berth-plugin.json")
Copy-Item -Force -Path $pagePath -Destination (Join-Path $stagePageDir "index.html")
Write-Host "Stage ready: $StageDir"

$signDir = $env:BERTH_PLUGIN_SIGNING_DIR
$berthCmd = Get-Command berth -ErrorAction SilentlyContinue
if ($signDir -and $berthCmd) {
    $rootKey = Join-Path $signDir "root.key"
    $publisherKey = Join-Path $signDir "publisher.key"
    if (-not (Test-Path $rootKey) -or -not (Test-Path $publisherKey)) {
        throw "BERTH_PLUGIN_SIGNING_DIR 缺少 root.key 或 publisher.key: $signDir"
    }
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    Write-Host "Packing signed plugin bundle -> $OutDir"
    & $berthCmd.Source plugin pack `
        --manifest (Join-Path $StageDir "berth-plugin.json") `
        --stage "$GoOS/$GoArch=$StageDir" `
        --stream $Stream `
        --root-key $rootKey `
        --publisher-key $publisherKey `
        --out $OutDir
    if ($LASTEXITCODE -ne 0) {
        throw "berth plugin pack 失败 (exit $LASTEXITCODE)"
    }
    Write-Host "Signed bundle ready: $OutDir"
} else {
    Write-Host "未签名 stage 已产出（未同时检测到 BERTH_PLUGIN_SIGNING_DIR 与 PATH 上的 berth）。"
    Write-Host "本地开发安装: berth plugin add `"$StageDir`""
}
