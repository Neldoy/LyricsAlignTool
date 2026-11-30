# 还原 LyricsAlignTool 的运行时环境（workenv + ffmpeg）
#
# 用法（在项目根目录，PowerShell）：
#   powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1
#
# 做三件事：
#   1. 下载官方 CPython 3.10.11 embeddable 包 -> 解压成 workenv\
#   2. 用 get-pip 装 requirements.txt -> workenv\Lib\site-packages
#   3. 下载 ffmpeg 7.1.1 essentials（gyan.dev）-> 取 ffmpeg.exe 到 ffmpeg\
#
# 全部为官方/推荐来源，见 docs\环境还原.md。

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
Write-Host "项目目录: $root"

$pyVer = "3.10.11"
$pyUrl = "https://www.python.org/ftp/python/$pyVer/python-$pyVer-embed-amd64.zip"
# gyan.dev 不保留旧版本路径（7.1.1 的 packages 链接会 404），所以默认取 release 包；
# 若需要与环境完全一致的 7.1.1，请自己下载后放到 ffmpeg\ffmpeg.exe，脚本会自动跳过。
$ffUrl = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"

function Get-File($url, $out) {
    Write-Host "下载 $url"
    # 超时保护：没有它，网络卡住时脚本会一直挂着不报错
    Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -TimeoutSec 120
}

$tmp = Join-Path $env:TEMP ("lyricsalign_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

# ---------- 1. Python ----------
if (Test-Path "workenv\python.exe") {
    Write-Host "[跳过] workenv 已存在"
} else {
    $zip = Join-Path $tmp "python-embed.zip"
    Get-File $pyUrl $zip
    New-Item -ItemType Directory -Path "workenv" -Force | Out-Null
    Expand-Archive -Path $zip -DestinationPath "workenv" -Force

    # embeddable 包默认不走 site，必须加 import site，否则 Lib\site-packages 不生效
    $pth = Get-ChildItem "workenv\python*._pth" | Select-Object -First 1
    if (-not $pth) { throw "解压后找不到 python*._pth，包结构可能变了" }
    @(
        "python310.zip",
        ".",
        "Lib/site-packages",
        "import site"
    ) | Set-Content -Path $pth.FullName -Encoding ASCII
    Write-Host "已写入 $($pth.Name)"

    New-Item -ItemType Directory -Path "workenv\Lib\site-packages" -Force | Out-Null

    # ---------- 2. pip + 依赖 ----------
    $getpip = Join-Path $tmp "get-pip.py"
    Get-File "https://bootstrap.pypa.io/get-pip.py" $getpip
    & "workenv\python.exe" $getpip --no-warn-script-location
    if ($LASTEXITCODE -ne 0) { throw "get-pip 失败" }
    & "workenv\python.exe" -m pip install --no-warn-script-location -r requirements.txt
    if ($LASTEXITCODE -ne 0) { throw "安装 requirements.txt 失败" }

    # pip 会把安装用的 .whl 留在 site-packages 里，白占 20MB，清掉
    Get-ChildItem "workenv\Lib\site-packages" -Filter "*.whl" -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

# ---------- 3. ffmpeg ----------
if (Test-Path "ffmpeg\ffmpeg.exe") {
    Write-Host "[跳过] ffmpeg 已存在"
} else {
    $ffzip = Join-Path $tmp "ffmpeg.zip"
    try {
        Get-File $ffUrl $ffzip
    } catch {
        throw ("ffmpeg 下载失败（内网访问 gyan.dev 常见，实测只有 ~10KB/s）。" +
               "最快的办法：从已装好的同事那里拷一个 ffmpeg.exe 放到 " +
               (Join-Path $root "ffmpeg\ffmpeg.exe") + " 即可，无需再跑本脚本。" +
               "原始错误：" + $_.Exception.Message)
    }
    $ffdir = Join-Path $tmp "ffmpeg"
    Expand-Archive -Path $ffzip -DestinationPath $ffdir -Force
    $exe = Get-ChildItem $ffdir -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if (-not $exe) { throw "压缩包里没有 ffmpeg.exe" }
    New-Item -ItemType Directory -Path "ffmpeg" -Force | Out-Null
    Copy-Item $exe.FullName "ffmpeg\ffmpeg.exe" -Force
    Write-Host "已放置 ffmpeg\ffmpeg.exe"
}

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue

# ---------- 4. 自检 ----------
Write-Host "`n=== 自检 ==="
& "workenv\python.exe" -c "import sys, flask, numpy; print('python', sys.version.split()[0]); print('flask', flask.__version__); print('numpy', numpy.__version__)"
if ($LASTEXITCODE -ne 0) { throw "依赖导入失败" }
& "ffmpeg\ffmpeg.exe" -version | Select-Object -First 1

Write-Host "`n完成。双击 run.bat 启动（或 workenv\python.exe launch.py）。"
