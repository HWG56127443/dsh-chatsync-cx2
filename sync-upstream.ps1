# CX2 同步脚本：上游插件更新后，把新的源码拉进本仓库并重新应用全部改良补丁
# 用法（PowerShell）：
#   .\sync-upstream.ps1                 # 同步当前已安装的插件源码到本仓库
#   .\sync-upstream.ps1 -PluginPath "C:\path\to\dsh-chatsync"
#
# 流程：
#   1. 备份当前 lib/ 到 .backup/<时间戳>/
#   2. 从已安装插件目录复制源码（不含 node_modules）
#   3. 重新应用全部 CX2 补丁（调用 patches/apply-all.mjs）
#   4. 校验语法
#   5. git add + commit（不自动 push，由你确认后手动 push）

param(
  [string]$PluginPath = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@dpskk2\dsh-chatsync"
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $repo ".backup\$stamp"

if (-not (Test-Path $PluginPath)) {
  Write-Error "插件目录不存在: $PluginPath"
  exit 1
}

Write-Host "[1/5] 备份当前源码 -> $backup"
New-Item -ItemType Directory -Force -Path $backup | Out-Null
foreach ($item in 'lib','docs','locale','scripts') {
  $src = Join-Path $repo $item
  if (Test-Path $src) { Copy-Item $src (Join-Path $backup $item) -Recurse -Force }
}

Write-Host "[2/5] 从 $PluginPath 复制源码"
foreach ($item in 'lib','docs','locale','scripts') {
  $dst = Join-Path $repo $item
  if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
  Copy-Item (Join-Path $PluginPath $item) $dst -Recurse -Force
}
foreach ($f in 'package.json','README.md','README.en.md','CHANGELOG.md','LICENSE','cordis.patch.yml','icon.png') {
  $src = Join-Path $PluginPath $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $repo $f) -Force }
}

Write-Host "[3/5] 重新应用 CX2 补丁"
$patcher = Join-Path $repo 'patches\apply-all.mjs'
if (-not (Test-Path $patcher)) {
  Write-Warning "未找到 $patcher，跳过补丁应用（源码未改良）"
} else {
  & node $patcher $repo
  if ($LASTEXITCODE -ne 0) { Write-Error "补丁应用失败"; exit 1 }
}

Write-Host "[4/5] 语法校验"
$fail = 0
Get-ChildItem (Join-Path $repo 'lib') -Recurse -Filter *.js | ForEach-Object {
  & node --check $_.FullName 2>$null
  if ($LASTEXITCODE -ne 0) { Write-Warning "语法错误: $($_.FullName)"; $fail++ }
}
if ($fail -gt 0) { Write-Error "$fail 个文件语法错误，已终止"; exit 1 }

Write-Host "[5/5] 提交"
Push-Location $repo
try {
  git add -A
  $ver = (Get-Content package.json -Raw | ConvertFrom-Json).version
  git commit -m "chore: sync upstream $ver + reapply CX2 patches ($stamp)" 2>$null
  if ($LASTEXITCODE -ne 0) { Write-Host "无变更可提交" }
  Write-Host "完成。确认无误后执行: git push"
} finally {
  Pop-Location
}
