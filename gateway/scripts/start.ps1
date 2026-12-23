$ErrorActionPreference = 'Stop'
$scripts = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $scripts
Set-Location $root

$py = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python314\python.exe'
if (-not (Test-Path $py)) {
  $cmd = Get-Command python -ErrorAction SilentlyContinue
  if ($cmd) { $py = $cmd.Source }
}
if (-not (Test-Path $py)) { Write-Error '未找到 Python 3.10+（期望 %LOCALAPPDATA%\Programs\Python\Python314\python.exe 或 PATH 中的 python）'; exit 1 }

if (-not (Test-Path (Join-Path $root 'data\config.json'))) { & $py -m doubao_gw.cli init }
if (-not (Test-Path (Join-Path $root '.env'))) {
  Write-Host '[start] .env 不存在：先尝试读取豆包客户端 DevTools 口（端口 9333），否则导入 magpie replay 快照…'
  & $py -m doubao_gw.identity --cdp 9333 --save
  if ($LASTEXITCODE -ne 0) { & $py -m doubao_gw.identity --from-replay --save }
}
& $py -m doubao_gw.gateway @args
