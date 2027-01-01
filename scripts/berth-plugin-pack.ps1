<#
.SYNOPSIS
打包并按需签名 mistral Berth 原生插件制品。

.DESCRIPTION
默认本地签名密钥目录：%USERPROFILE%\.berth-signing\mistral（含 root.key 与 publisher.key，由
`berth plugin keygen --out "$env:USERPROFILE\.berth-signing\mistral"` 生成，仅当前用户可读，严禁提交到仓库）。
可通过 -SigningDir / $env:BERTH_PLUGIN_SIGNING_DIR 覆盖密钥目录，通过 -BerthExe / $env:BERTH_EXE 指定离线 berth CLI。
签名完成后可用 `berth plugin verify <OutDir> --root-pin <root_pin>` 校验四件套与归档摘要。
#>
[CmdletBinding()]
param(
    [string]$StageDir = "",
    [string]$OutDir = "",
    [string]$Stream = $env:BERTH_PLUGIN_STREAM,
    [string]$GoOS = "windows",
    [string]$GoArch = "amd64",
    [string]$Version = $env:VERSION,
    [string]$SupplementRepository = $env:SUPPLEMENT_REPOSITORY,
    [string]$UpdatePublicKey = $env:UPDATE_PUBLIC_KEY,
    [string]$Sequence = $env:BERTH_PLUGIN_SEQUENCE,
    [string]$Previous = $env:BERTH_PLUGIN_PREVIOUS,
    [string]$Expires = $env:BERTH_PLUGIN_EXPIRES,
    [string]$SigningDir = $env:BERTH_PLUGIN_SIGNING_DIR,
    [string]$BerthExe = $env:BERTH_EXE,
    [switch]$Unsigned,
    [switch]$StageOnly,
    [switch]$SkipNativeUiBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (& git rev-parse --show-toplevel).Trim()
if (-not $repoRoot) {
    $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

$manifestPath = Join-Path $repoRoot "berth\berth-plugin.json"
$updatePublicKeyPath = Join-Path $repoRoot "berth\update-public-key.txt"
$nativeUiDir = Join-Path $repoRoot "berth\ui"
$nativeUiDistDir = Join-Path $repoRoot "berth\dist\ui"
$nativeUiEntry = Join-Path $nativeUiDistDir "index.mjs"
$nativeUiStyle = Join-Path $nativeUiDistDir "style.css"
if (-not (Test-Path $manifestPath)) {
    throw "未找到插件清单: $manifestPath"
}
if (-not (Test-Path $updatePublicKeyPath)) {
    throw "未找到 UPDATE_PUBLIC_KEY 来源文件: $updatePublicKeyPath"
}
if (-not (Test-Path (Join-Path $nativeUiDir "package.json"))) {
    throw "未找到原生插件 UI 目录: $nativeUiDir"
}

Write-Host "[0/6] 校验核心接口与 sidecar 契约无漂移..."
& go run (Join-Path $repoRoot "scripts\gen_sidecar_contract.go") --check
if ($LASTEXITCODE -ne 0) {
    throw "sidecar 契约校验失败：请先运行 go run ./scripts/gen_sidecar_contract.go 并提交最新生成产物。"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $manifest.version -or -not $manifest.repo) {
    throw "berth-plugin.json 缺少 version 或 repo"
}

if (-not $Stream) {
    $Stream = "github:$(([string]$manifest.repo).ToLowerInvariant())"
} else {
    $Stream = $Stream.ToLowerInvariant()
}
if (-not $Version) {
    $Version = [string]$manifest.version
}
if (-not $SupplementRepository) {
    $SupplementRepository = [string]$manifest.repo
}
$expectedUpdatePublicKey = (Get-Content -LiteralPath $updatePublicKeyPath -Raw -Encoding UTF8).Trim()
if (-not $expectedUpdatePublicKey -or $expectedUpdatePublicKey.IndexOfAny([char[]]@("`r", "`n")) -ge 0) {
    throw "berth\update-public-key.txt 必须包含单行有效的 Base64 编码 32 字节 Ed25519 公钥。"
}
$requestedUpdatePublicKey = if ($UpdatePublicKey) { $UpdatePublicKey.Trim() } else { "" }
if ($requestedUpdatePublicKey -and $requestedUpdatePublicKey -cne $expectedUpdatePublicKey) {
    throw "传入的 UPDATE_PUBLIC_KEY 与 $updatePublicKeyPath 不一致，拒绝打包。"
}
$UpdatePublicKey = $expectedUpdatePublicKey
try {
    $pubKeyBytes = [Convert]::FromBase64String($UpdatePublicKey)
} catch {
    throw "UPDATE_PUBLIC_KEY 不是有效的 Base64 字符串。"
}
if ($pubKeyBytes.Length -ne 32) {
    throw "UPDATE_PUBLIC_KEY 必须解码为 32 字节 Ed25519 公钥（当前 $($pubKeyBytes.Length) 字节）。"
}

if (-not $StageDir) {
    $StageDir = Join-Path $repoRoot "dist\berth-plugin\stage\mistral"
}
if (-not $OutDir) {
    $OutDir = Join-Path $repoRoot "dist\berth-plugin\out"
}

if (-not $SkipNativeUiBuild) {
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($npmCmd) {
        Write-Host "Building Berth native UI bundle..."
        if (-not (Test-Path (Join-Path $nativeUiDir "node_modules"))) {
            & $npmCmd.Source --prefix $nativeUiDir install
            if ($LASTEXITCODE -ne 0) { throw "npm install (berth/ui) 失败 (exit $LASTEXITCODE)" }
        }
        & $npmCmd.Source --prefix $nativeUiDir run check
        if ($LASTEXITCODE -ne 0) { throw "npm run check (berth/ui) 失败 (exit $LASTEXITCODE)" }
        & $npmCmd.Source --prefix $nativeUiDir run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build (berth/ui) 失败 (exit $LASTEXITCODE)" }
    } else {
        Write-Warning "未检测到 npm，跳过 berth/ui 构建（需确保 berth/dist/ui 产物已预构建）。"
    }
}

if (-not (Test-Path $nativeUiEntry) -or (Get-Item -LiteralPath $nativeUiEntry).Length -eq 0) {
    throw "缺少或为空的原生 UI 入口产物: $nativeUiEntry"
}
if (-not (Test-Path $nativeUiStyle) -or (Get-Item -LiteralPath $nativeUiStyle).Length -eq 0) {
    throw "缺少或为空的原生 UI 样式产物: $nativeUiStyle"
}

# Clean stage directory before building (guard against dangerous paths).
$resolvedStage = [System.IO.Path]::GetFullPath($StageDir)
$resolvedRepo = [System.IO.Path]::GetFullPath($repoRoot)
$stageRoot = [System.IO.Path]::GetPathRoot($resolvedStage)
if (-not $resolvedStage -or $resolvedStage -eq $stageRoot -or $resolvedStage -eq $resolvedRepo) {
    throw "拒绝清空不安全的 StageDir: $StageDir"
}
if (Test-Path -LiteralPath $resolvedStage) {
    Remove-Item -LiteralPath $resolvedStage -Recurse -Force
}

$binDir = Join-Path $StageDir "bin"
$stageUiDir = Join-Path $StageDir "dist\ui"
New-Item -ItemType Directory -Force -Path $binDir, $stageUiDir | Out-Null

$prevCgo = $env:CGO_ENABLED
$prevGoOS = $env:GOOS
$prevGoArch = $env:GOARCH
try {
    Push-Location $repoRoot
    $ext = ""
    $guiLdflag = ""
    $env:CGO_ENABLED = "0"
    if ($GoOS -eq "windows") {
        $ext = ".exe"
        $guiLdflag = "-H windowsgui"
    }
    $env:GOOS = $GoOS
    $env:GOARCH = $GoArch

    $mistralOut = Join-Path $binDir "mistral$ext"
    $sidecarOut = Join-Path $binDir "mistral-berth-sidecar$ext"
    $appPkg = "github.com/shusfun/mistral/internal/app"
    $mistralLdflags = "-s -w $guiLdflag -X $appPkg.Version=$Version -X $appPkg.SupplementRepository=$SupplementRepository -X $appPkg.UpdatePublicKey=$UpdatePublicKey"

    Write-Host "Building mistral ($GoOS/$GoArch, CGO_ENABLED=0, version=$Version, supplement=$SupplementRepository) -> $mistralOut"
    & go build -trimpath "-ldflags=$mistralLdflags" -o $mistralOut ./cmd/mistral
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
Copy-Item -Force -Path $nativeUiEntry -Destination (Join-Path $stageUiDir "index.mjs")
Copy-Item -Force -Path $nativeUiStyle -Destination (Join-Path $stageUiDir "style.css")
Write-Host "Stage ready: $StageDir"

# Centralized Berth CLI pack invocation (K3 final CLI contract):
#   Phase 1 (unsigned): berth plugin pack --unsigned --manifest $manifestPath --stage "$GoOS/$GoArch=$StageDir" --out $OutDir
#   Phase 2 (sign):     berth plugin sign --manifest $manifestPath --artifacts <dir>... --stream $Stream --root-key-file <f> --publisher-key-file <f> --out <dir> [--sequence N | --previous <dir>] [--expires <d>]
#   Single-step:        berth plugin pack --manifest $manifestPath --stage "$GoOS/$GoArch=$StageDir" --stream $Stream --root-key-file <f> --publisher-key-file <f> --out $OutDir [--sequence N | --previous <dir>] [--expires <d>]
function Invoke-BerthPack {
    param(
        [string]$BerthExe,
        [bool]$IsUnsigned,
        [string]$RootKeyFile,
        [string]$PublisherKeyFile
    )
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $argsList = @(
        "plugin", "pack",
        "--manifest", $manifestPath,
        "--stage", "$GoOS/$GoArch=$StageDir",
        "--out", $OutDir
    )
    if ($IsUnsigned) {
        $argsList += "--unsigned"
    } else {
        $argsList += @("--stream", $Stream, "--root-key-file", $RootKeyFile, "--publisher-key-file", $PublisherKeyFile)
        if ($Sequence) { $argsList += @("--sequence", $Sequence) }
        if ($Previous) { $argsList += @("--previous", $Previous) }
        if ($Expires)  { $argsList += @("--expires", $Expires) }
    }
    & $BerthExe @argsList
    if ($LASTEXITCODE -ne 0) {
        throw "berth plugin pack 失败 (exit $LASTEXITCODE)"
    }
}

$wantUnsigned = $Unsigned.IsPresent -or ($env:BERTH_PLUGIN_UNSIGNED -eq "1")
$wantStageOnly = $StageOnly.IsPresent -or ($env:BERTH_PLUGIN_STAGE_ONLY -eq "1")
$defaultSignDir = if ($HOME) { Join-Path $HOME ".berth-signing\mistral" } else { "" }
$signDir = if ($SigningDir) { $SigningDir.Trim() } else { "" }
$usedDefaultSignDir = $false
if (-not $wantUnsigned -and -not $wantStageOnly -and -not $signDir -and $defaultSignDir) {
    if ((Test-Path (Join-Path $defaultSignDir "root.key")) -and (Test-Path (Join-Path $defaultSignDir "publisher.key"))) {
        $signDir = $defaultSignDir
        $usedDefaultSignDir = $true
    }
}

$resolvedBerthExe = ""
if ($BerthExe) {
    $resolvedBerthExe = $BerthExe.Trim()
    if (-not (Test-Path -LiteralPath $resolvedBerthExe)) {
        throw "指定的 -BerthExe / BERTH_EXE 不存在: $resolvedBerthExe"
    }
} else {
    $berthCmd = Get-Command berth.com -ErrorAction SilentlyContinue
    if (-not $berthCmd) {
        $berthCmd = Get-Command berth -ErrorAction SilentlyContinue
    }
    if ($berthCmd) {
        $resolvedBerthExe = $berthCmd.Source
    }
}

if ($wantStageOnly) {
    Write-Host "仅产出未签名 stage（-StageOnly / BERTH_PLUGIN_STAGE_ONLY=1）。"
    Write-Host "本地开发安装: berth plugin add --dev-native `"$StageDir`" --confirmed"
} elseif ($wantUnsigned) {
    if (-not $resolvedBerthExe) {
        throw "已请求 -Unsigned / BERTH_PLUGIN_UNSIGNED=1，但未找到 berth CLI（可传 -BerthExe 或加入 PATH）。"
    }
    Write-Host "Packing unsigned plugin artifact -> $OutDir"
    Invoke-BerthPack -BerthExe $resolvedBerthExe -IsUnsigned $true -RootKeyFile "" -PublisherKeyFile ""
    Write-Host "Unsigned artifact ready: $OutDir"
} elseif ($signDir) {
    if (-not $resolvedBerthExe) {
        if ($usedDefaultSignDir) {
            Write-Warning "检测到默认签名目录 $signDir，但未找到 berth CLI，仅保留 stage。可传 -BerthExe 或将 berth 加入 PATH 后重试。"
            return
        }
        throw "已设置 -SigningDir / BERTH_PLUGIN_SIGNING_DIR，但未找到 berth CLI（可传 -BerthExe 或加入 PATH）。"
    }
    $rootKey = Join-Path $signDir "root.key"
    $publisherKey = Join-Path $signDir "publisher.key"
    if (-not (Test-Path $rootKey) -or -not (Test-Path $publisherKey)) {
        throw "签名目录缺少 root.key 或 publisher.key: $signDir"
    }
    Write-Host "Packing signed plugin bundle -> $OutDir (stream=$Stream, signingDir=$signDir)"
    Invoke-BerthPack -BerthExe $resolvedBerthExe -IsUnsigned $false -RootKeyFile $rootKey -PublisherKeyFile $publisherKey
    Write-Host "Signed bundle ready: $OutDir"
} else {
    Write-Host "未签名 stage 已产出（未设置 -SigningDir / BERTH_PLUGIN_SIGNING_DIR，且默认目录 $defaultSignDir 未找到密钥）。"
    Write-Host "初始化本地签名密钥: berth plugin keygen --out `"$defaultSignDir`""
}
