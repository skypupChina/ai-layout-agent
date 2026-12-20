# build.ps1 - 把 src\*.js（按文件名顺序）+ 入口脚本拼成单个 invoke 脚本
#
# 用法：
#   powershell -File src\router\build.ps1                      # → src\cli_bridge\steps\_built_autoroute.js
#   powershell -File src\router\build.ps1 -Out my_route        # 自定义输出名
#   powershell -File src\router\build.ps1 -Profile demo        # 选板级 profile（demo / demo2）
#   powershell -File src\router\build.ps1 -Entry steps\autoroute_incremental_entry.js
#
# 说明：src/agent/pipeline.py 在编排时也会做同样的拼接（纯 Python，不依赖本脚本）；
#       本脚本供手工调试 / 评委单独构建使用。
param(
    [string]$Out = '_built_autoroute',
    [string]$Src = "$PSScriptRoot\src",
    [string]$Dst = "$PSScriptRoot\..\cli_bridge\steps",
    [string]$Entry = "$PSScriptRoot\autoroute_entry.js",
    [ValidateSet('demo', 'demo2')]
    [string]$Profile = 'demo2'
)

$files = Get-ChildItem -Path $Src -Filter 'ai_0*.js' | Sort-Object Name
if (-not $files) { throw "no source files in $Src" }

$sb = New-Object System.Text.StringBuilder
[void]$sb.AppendLine("// ===== build profile =====")
[void]$sb.AppendLine("const AI_PROFILE_OVERRIDE = '$Profile';")
[void]$sb.AppendLine("")
foreach ($f in $files) {
    $txt = [System.IO.File]::ReadAllText($f.FullName, [System.Text.Encoding]::UTF8)
    [void]$sb.AppendLine("// ===== $($f.Name) =====")
    [void]$sb.AppendLine($txt)
    [void]$sb.AppendLine("")
}
if ($Entry -and (Test-Path $Entry)) {
    $etxt = [System.IO.File]::ReadAllText($Entry, [System.Text.Encoding]::UTF8)
    [void]$sb.AppendLine("// ===== entry: $(Split-Path $Entry -Leaf) =====")
    [void]$sb.AppendLine($etxt)
}

$target = Join-Path $Dst ($Out + '.js')
$enc = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($target, $sb.ToString(), $enc)
Write-Host ("built {0}  ({1} files: {2})" -f $target, $files.Count, (($files | ForEach-Object { $_.Name }) -join ', '))