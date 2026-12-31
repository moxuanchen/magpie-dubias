<#
.SYNOPSIS
    Magpie Dubias 插件 Windows 一键安装、校验与卸载脚本。

.DESCRIPTION
    自动定位本机 Magpie CLI (magpie.com / magpie.exe)、内置 Bun 运行时与配置目录，
    在不破坏任何现有 Magpie 登录态、密钥或配置的前提下完成本地插件注册、启用与健康核验。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1
    安装并启用本地插件，随后执行完整健康核验。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1 -Verify
    只读核验插件文件完整性、Magpie 注册状态、gateway.json 与运行端口（不改动任何配置）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\install-magpie.ps1 -Uninstall
    从 Magpie 移除本插件（保留所有账号、密钥与其他插件）。
#>
[CmdletBinding()]
param(
    [switch]$Verify,
    [switch]$Uninstall,
    [switch]$Force,
    [int]$Port = 45678,
    [string]$MagpiePath = '',
    [string]$ConfigDir = '',
    [switch]$SetupAdminKeyHelp
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch {
    # Ignore console encoding error in non-interactive hosts
}

$PluginDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ExpectedPkgName = 'magpie-dubias'
if ([string]::IsNullOrWhiteSpace($ConfigDir)) {
    $homeBase = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE } else { $HOME }
    $ConfigDir = Join-Path $homeBase '.config\magpie'
}

function Write-Info([string]$Msg) { Write-Host "[INFO] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[OK]   $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[FAIL] $Msg" -ForegroundColor Red }

# Windows PowerShell 5.1 turns native command stderr lines into terminating errors when
# ErrorActionPreference=Stop + 2>&1. Wrap CLI calls cleanly and check real $LASTEXITCODE.
function Invoke-MagpieCli([string]$Cli, [string[]]$CliArgs) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = & $Cli @CliArgs 2>&1
        $code = $LASTEXITCODE
        $text = (($lines | ForEach-Object { $_.ToString() }) -join "`n").Trim()
        return @{ ExitCode = $code; Output = $text }
    } finally {
        $ErrorActionPreference = $prevPref
    }
}

function Find-MagpieCli([string]$Override) {
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($Override)) {
        $candidates += $Override
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\magpie\magpie.com')
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\magpie\magpie.exe')
    }

    $regKeys = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($rk in $regKeys) {
        try {
            $hit = Get-ItemProperty $rk -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^Magpie' } | Select-Object -First 1
            if ($hit -and $hit.InstallLocation) {
                $candidates += (Join-Path $hit.InstallLocation 'magpie.com')
                $candidates += (Join-Path $hit.InstallLocation 'magpie.exe')
            }
        } catch {}
    }

    foreach ($cmdName in @('magpie.com', 'magpie.exe', 'magpie')) {
        $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) { $candidates += $cmd.Source }
    }

    foreach ($c in ($candidates | Select-Object -Unique)) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $c).Path
        }
    }
    return $null
}

function Find-MagpieBun {
    $homeBase = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE } else { $HOME }
    if (-not [string]::IsNullOrWhiteSpace($homeBase)) {
        $bunRoot = Join-Path $homeBase '.cache\magpie\bun'
        if (Test-Path -LiteralPath $bunRoot -PathType Container) {
            $found = Get-ChildItem -LiteralPath $bunRoot -Recurse -Filter 'magpie-bun.exe' -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if ($found) { return $found.FullName }
        }
    }
    $cmd = Get-Command bun -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    return $null
}

function Find-RegisteredSpec([string]$CfgDir) {
    $pluginsJsonPath = Join-Path $CfgDir 'plugins.json'
    if (-not (Test-Path -LiteralPath $pluginsJsonPath -PathType Leaf)) { return $null }
    try {
        $pj = Get-Content -LiteralPath $pluginsJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $normPlugin = $PluginDir.TrimEnd('\', '/').ToLowerInvariant()
        foreach ($entry in @($pj.plugins)) {
            if (-not $entry -or -not $entry.spec) { continue }
            $specStr = [string]$entry.spec
            $normSpec = $specStr.TrimEnd('\', '/').ToLowerInvariant()
            if ($normSpec -eq $normPlugin -or $specStr -like "*$ExpectedPkgName*") {
                return $entry
            }
        }
    } catch {}
    return $null
}

function Test-PluginFiles([string]$Root) {
    $errors = @()
    $pkgPath = Join-Path $Root 'package.json'
    if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) {
        $errors += "缺少 package.json: $pkgPath"
        return @{ Ok = $false; Package = $null; Errors = $errors }
    }

    try {
        $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        $errors += "package.json 解析失败: $($_.Exception.Message)"
        return @{ Ok = $false; Package = $null; Errors = $errors }
    }

    if ($pkg.name -ne $ExpectedPkgName) {
        $errors += "package.json name 不匹配（期望 $ExpectedPkgName，实际 $($pkg.name)）"
    }

    $requiredRel = @()
    if ($pkg.main) { $requiredRel += $pkg.main }
    if ($pkg.magpie -and $pkg.magpie.page -and $pkg.magpie.page.file) {
        $requiredRel += $pkg.magpie.page.file
    } else {
        $errors += 'package.json 缺少 magpie.page.file 配置'
    }
    $requiredRel += 'boot/boot.css'
    $requiredRel += 'web/index.html'
    $requiredRel += 'web/palette.css'
    $requiredRel += 'web/app.js'
    $requiredRel += 'web/liquid-glass.js'
    $requiredRel += 'web/fl-dropdown.js'
    $requiredRel += 'web/style.css'
    $requiredRel += 'src/engines/index.js'

    foreach ($rel in ($requiredRel | Select-Object -Unique)) {
        $full = Join-Path $Root ($rel -replace '^\./', '' -replace '/', '\')
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            $errors += "缺少关键文件: $rel"
        }
    }

    $vendorData = Join-Path $Root 'vendor\data'
    if (-not (Test-Path -LiteralPath $vendorData -PathType Container)) {
        $errors += '缺少离线指纹库目录: vendor/data'
    } else {
        $gzFiles = @(Get-ChildItem -LiteralPath $vendorData -File -ErrorAction SilentlyContinue)
        if ($gzFiles.Count -lt 2) {
            $errors += "vendor/data 离线库文件数量异常（仅 $($gzFiles.Count) 个）"
        }
    }

    return @{ Ok = ($errors.Count -eq 0); Package = $pkg; Errors = $errors }
}

function Show-AdminKeyHelp([string]$CfgDir) {
    $dataDir = Join-Path $CfgDir 'magpie-dubias'
    $keyFile = Join-Path $dataDir 'admin-key'
    Write-Host ''
    Write-Host '=== 可选：启用账号启停管理权限（admin-key）===' -ForegroundColor Cyan
    Write-Host '默认情况下本插件以只读检测模式运行，无需任何密钥。'
    Write-Host '如需在页面内执行「启用 / 仅启用 / 屏蔽 / 恢复」账号操作，请按以下步骤配置本地专用管理密钥：'
    Write-Host ''
    Write-Host '  1. 在 Magpie 创建一个本机专用 gateway key 并开启 local admin 权限：'
    Write-Host '     magpie gateway-key add magpie-dubias'
    Write-Host '     magpie gateway-key admin <新密钥ID> local'
    Write-Host '  2. 将该密钥纯文本写入以下路径（仅本机可读，严禁上传或分享）：'
    Write-Host "     $keyFile"
    Write-Host '  3. 或在启动前设置环境变量 MAGPIE_DUBIAS_ADMIN_KEY（兼容旧变量 MAGPIE_MODELDIAL_ADMIN_KEY）。'
    Write-Host ''
}

function Invoke-Verify([string]$Cli, [string]$BunPath, [string]$CfgDir, [int]$CheckPort) {
    Write-Host '============================================================'
    Write-Host '  Magpie Dubias 插件环境核验'
    Write-Host '============================================================'

    $allOk = $true
    $fileCheck = Test-PluginFiles $PluginDir
    if ($fileCheck.Ok) {
        Write-Ok "插件目录文件完整: $PluginDir (v$($fileCheck.Package.version))"
    } else {
        $allOk = $false
        foreach ($e in $fileCheck.Errors) { Write-Err $e }
    }

    if ($Cli) {
        Write-Ok "Magpie CLI: $Cli"
    } else {
        $allOk = $false
        Write-Err '未找到 magpie.com / magpie.exe，请先安装 Magpie 或传入 -MagpiePath'
    }

    if ($BunPath) {
        $bunRes = Invoke-MagpieCli $BunPath @('--version')
        if ($bunRes.ExitCode -eq 0 -and $bunRes.Output) {
            Write-Ok "Magpie Bun 运行时: $BunPath (v$($bunRes.Output))"
        } else {
            Write-Warn "发现 Bun 但无法读取版本: $BunPath"
        }
    } else {
        Write-Warn '未检测到 Magpie 缓存 Bun（首次启用插件时 Magpie 会自动下载）'
    }

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $nodeRes = Invoke-MagpieCli $nodeCmd.Source @('-v')
        Write-Ok "Node.js: $($nodeCmd.Source) ($($nodeRes.Output))"
    }

    # Check gateway.json (strictly non-secret fields only)
    $gwPath = Join-Path $CfgDir 'gateway.json'
    if (Test-Path -LiteralPath $gwPath -PathType Leaf) {
        try {
            $gw = Get-Content -LiteralPath $gwPath -Raw -Encoding UTF8 | ConvertFrom-Json
            Write-Ok "Magpie 网关已配置: addr=$($gw.addr) version=$($gw.version) pid=$($gw.pid) serves=$($gw.serves)"
        } catch {
            Write-Warn "gateway.json 存在但解析异常: $gwPath"
        }
    } else {
        Write-Warn "未检测到运行中的 gateway.json（请确认 Magpie 应用已启动）: $gwPath"
    }

    # Check plugins.json / plugins/package.json / plugin-loaded.json
    $registeredEntry = Find-RegisteredSpec $CfgDir
    $registeredInJson = ($null -ne $registeredEntry)
    $isOff = $false

    if ($registeredInJson) {
        $isOff = ($registeredEntry.PSObject.Properties.Name -contains 'off') -and ($registeredEntry.off -eq $true)
        if ($isOff) {
            Write-Warn "plugins.json 中已登记但处于关闭状态 (off=true): $($registeredEntry.spec)"
        } else {
            Write-Ok "plugins.json 已登记且启用: $($registeredEntry.spec)"
        }
    } else {
        Write-Warn "plugins.json 中尚未登记 $ExpectedPkgName"
    }

    $pluginsPkgPath = Join-Path $CfgDir 'plugins\package.json'
    if (Test-Path -LiteralPath $pluginsPkgPath -PathType Leaf) {
        try {
            $pp = Get-Content -LiteralPath $pluginsPkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $hasDep = $pp.dependencies -and ($pp.dependencies.PSObject.Properties.Name -contains $ExpectedPkgName)
            if ($hasDep) {
                Write-Ok "plugins/package.json 已包含依赖: $ExpectedPkgName -> $($pp.dependencies.$ExpectedPkgName)"
            } else {
                Write-Info 'plugins/package.json 仅列 npm 远程插件，本地路径插件直接由 plugins.json 托管'
            }
        } catch {
            Write-Warn '读取 plugins/package.json 失败'
        }
    }

    $pluginLoadedPath = Join-Path $CfgDir 'plugin-loaded.json'
    if (Test-Path -LiteralPath $pluginLoadedPath -PathType Leaf) {
        Write-Ok 'plugin-loaded.json 存在（page 型插件以 magpie plugin list 与运行端口为准）'
    }

    # Check magpie plugin list
    $recognizedByCli = $false
    if ($Cli) {
        $listRes = Invoke-MagpieCli $Cli @('plugin', 'list')
        if ($listRes.ExitCode -eq 0 -and (
            $listRes.Output -match [regex]::Escape($ExpectedPkgName) -or
            $listRes.Output -match [regex]::Escape($PluginDir)
        )) {
            $recognizedByCli = $true
            Write-Ok "magpie plugin list 已识别插件 ($ExpectedPkgName)"
        } else {
            Write-Warn "magpie plugin list 当前未列出 $ExpectedPkgName"
        }
    }

    # Check local service port
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$CheckPort/" -Method Head -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
        Write-Ok "本机插件服务已在 http://127.0.0.1:$CheckPort/ 正常响应 (HTTP $($resp.StatusCode))"
    } catch {
        Write-Info "端口 127.0.0.1:$CheckPort 当前未监听（在 Magpie 界面打开插件或重启插件宿主后会自动拉起）"
    }

    # Check optional admin-key presence (NEVER print contents!)
    $adminKeyFile = Join-Path $CfgDir 'magpie-dubias\admin-key'
    $legacyAdminKeyFile = Join-Path $CfgDir 'modeldial-detector\admin-key'
    if (
        (Test-Path -LiteralPath $adminKeyFile -PathType Leaf) -or
        (Test-Path -LiteralPath $legacyAdminKeyFile -PathType Leaf) -or
        (-not [string]::IsNullOrWhiteSpace($env:MAGPIE_DUBIAS_ADMIN_KEY)) -or
        (-not [string]::IsNullOrWhiteSpace($env:MAGPIE_MODELDIAL_ADMIN_KEY))
    ) {
        Write-Ok '已检测到本机 admin-key（可管理账号启停；内容不输出）'
    } else {
        Write-Info '当前为只读检测模式（未配置 admin-key，如需启停管理可加 -SetupAdminKeyHelp 查看说明）'
    }

    if ($Verify) {
        if ($allOk -and ($registeredInJson -or $recognizedByCli) -and (-not $isOff)) {
            Write-Ok '核验通过：插件已就绪并被 Magpie 正常识别。'
            return 0
        } elseif ($allOk) {
            Write-Warn '插件目录完整，但尚未在 Magpie 中注册或处于关闭状态。可运行不带 -Verify 的 install-magpie.ps1 安装。'
            return 2
        } else {
            Write-Err '核验未通过，请先修复上述错误。'
            return 1
        }
    }

    if ($allOk -and ($registeredInJson -or $recognizedByCli) -and (-not $isOff)) {
        return 0
    }
    return 1
}

if ($Port -lt 1024 -or $Port -gt 65535) {
    Write-Err "无效端口号 $Port（必须在 1024-65535 之间）"
    exit 1
}

$cli = Find-MagpieCli $MagpiePath
$bun = Find-MagpieBun

if ($SetupAdminKeyHelp) {
    Show-AdminKeyHelp $ConfigDir
    if (-not $Verify -and -not $Uninstall) { exit 0 }
}

if ($Verify) {
    $code = Invoke-Verify -Cli $cli -BunPath $bun -CfgDir $ConfigDir -CheckPort $Port
    exit $code
}

if (-not $cli) {
    Write-Err '未找到本机 Magpie（magpie.com / magpie.exe）。请确认已安装 Magpie 或通过 -MagpiePath 指定路径。'
    exit 1
}

if ($Uninstall) {
    $existing = Find-RegisteredSpec $ConfigDir
    $targetSpec = if ($existing -and $existing.spec) { [string]$existing.spec } else { $PluginDir }
    Write-Info "正在从 Magpie 移除插件 $targetSpec（不会触碰任何账号、登录态或网关配置）..."
    $rmRes = Invoke-MagpieCli $cli @('plugin', 'rm', $targetSpec)
    if ($rmRes.ExitCode -eq 0) {
        Write-Ok '插件已卸载。'
        if ($rmRes.Output) { Write-Host $rmRes.Output }
        exit 0
    } else {
        Write-Warn "magpie plugin rm 返回退出码 $($rmRes.ExitCode)：$($rmRes.Output)"
        exit $rmRes.ExitCode
    }
}

# Install flow
$preCheck = Test-PluginFiles $PluginDir
if (-not $preCheck.Ok) {
    Write-Err '安装前插件文件检查失败：'
    foreach ($e in $preCheck.Errors) { Write-Err "  - $e" }
    exit 1
}
Write-Ok "本地插件校验通过: $ExpectedPkgName v$($preCheck.Package.version)"

$existingEntry = Find-RegisteredSpec $ConfigDir
$alreadyInstalled = ($null -ne $existingEntry)
$activeSpec = if ($alreadyInstalled) { [string]$existingEntry.spec } else { $PluginDir }

if ($alreadyInstalled -and $Force) {
    Write-Info "检测到已安装旧登记且指定了 -Force，先移除 $activeSpec 再重新添加..."
    Invoke-MagpieCli $cli @('plugin', 'rm', $activeSpec) | Out-Null
    $alreadyInstalled = $false
    $activeSpec = $PluginDir
}

if (-not $alreadyInstalled) {
    Write-Info "正在通过 Magpie CLI 注册本地插件: $PluginDir"
    $addRes = Invoke-MagpieCli $cli @('plugin', 'add', '--yes', $PluginDir)
    if ($addRes.ExitCode -ne 0) {
        Write-Err "magpie plugin add 失败 (exit=$($addRes.ExitCode)):`n$($addRes.Output)"
        exit $addRes.ExitCode
    }
    if ($addRes.Output) { Write-Info $addRes.Output }
    $refreshed = Find-RegisteredSpec $ConfigDir
    if ($refreshed -and $refreshed.spec) { $activeSpec = [string]$refreshed.spec }
} else {
    Write-Info "插件 $activeSpec 已在 Magpie 中登记，跳过重复添加（如需重装请加 -Force）。"
}

Write-Info "确保插件处于启用状态 ($activeSpec)..."
$onRes = Invoke-MagpieCli $cli @('plugin', 'on', $activeSpec)
if ($onRes.ExitCode -ne 0) {
    Write-Warn "magpie plugin on 返回退出码 $($onRes.ExitCode)：$($onRes.Output)"
}

if ($Port -ne 45678) {
    Write-Info "设置自定义服务端口: $Port"
    $optJson = "{`"port`":$Port}"
    $optRes = Invoke-MagpieCli $cli @('plugin', 'options', $activeSpec, $optJson)
    if ($optRes.ExitCode -ne 0) {
        Write-Warn "设置端口选项失败: $($optRes.Output)"
    }
}

Start-Sleep -Seconds 2
Write-Host ''
$verifyCode = Invoke-Verify -Cli $cli -BunPath $bun -CfgDir $ConfigDir -CheckPort $Port
if ($verifyCode -eq 0) {
    Write-Ok '安装并核验成功！请打开 Magpie 侧边栏中的「Magpie Dubias」页面开始检测。'
    exit 0
} else {
    Write-Warn "安装步骤已执行，但核验返回码 $verifyCode，请检查上方输出日志。"
    exit $verifyCode
}
