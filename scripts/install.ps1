# Installs or updates SFU Grade Hub on Windows, then starts it:
#   irm https://raw.githubusercontent.com/Shadowqsy/sfu-grade-hub/main/scripts/install.ps1 | iex
# Your grades and settings live in %LOCALAPPDATA%\sfu-grade-hub, so updating never touches them.
# Set $env:SFU_GRADE_HUB_DIR to install somewhere other than your user folder.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads very slow in Windows PowerShell
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repo = 'Shadowqsy/sfu-grade-hub'
  $dir = if ($env:SFU_GRADE_HUB_DIR) { $env:SFU_GRADE_HUB_DIR } else { Join-Path $env:USERPROFILE 'sfu-grade-hub' }

  if (Test-Path -LiteralPath (Join-Path $dir '.git')) {
    throw "$dir is a git checkout. Update it with git pull, or set SFU_GRADE_HUB_DIR to another folder."
  }
  if ((Test-Path -LiteralPath $dir) -and -not (Test-Path -LiteralPath (Join-Path $dir 'run.py')) -and (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1)) {
    throw "$dir already exists and is not SFU Grade Hub. Set SFU_GRADE_HUB_DIR to another folder."
  }

  $url = $null
  try {
    $release = Invoke-RestMethod -UseBasicParsing "https://api.github.com/repos/$repo/releases/latest"
    $url = $release.assets | Where-Object { $_.name -like '*.zip' } | Select-Object -First 1 -ExpandProperty browser_download_url
  } catch { }
  if (-not $url) {
    # The API allows 60 requests an hour per network, which a campus can use up. This redirect has no such limit.
    try {
      $page = (Invoke-WebRequest -UseBasicParsing "https://github.com/$repo/releases/latest").BaseResponse
      $final = if ($page.ResponseUri) { $page.ResponseUri.AbsoluteUri } else { $page.RequestMessage.RequestUri.AbsoluteUri }
      if ($final -match '/releases/tag/([^/?#]+)') {
        $url = "https://github.com/$repo/releases/download/$($Matches[1])/sfu-grade-hub-$($Matches[1]).zip"
      }
    } catch { }
  }
  if (-not $url) {
    Write-Host 'No release was found, so the source code will be downloaded. It must be built with Node.js before it can start.'
    $url = "https://github.com/$repo/archive/refs/heads/main.zip"
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("sfu-grade-hub-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading $url"
    $zip = Join-Path $tmp 'hub.zip'
    $out = Join-Path $tmp 'out'
    Invoke-WebRequest -UseBasicParsing $url -OutFile $zip
    Expand-Archive -LiteralPath $zip -DestinationPath $out
    $run = Get-ChildItem -LiteralPath $out -Recurse -Depth 1 -Filter 'run.py' | Select-Object -First 1
    if (-not $run) { throw 'The download does not contain run.py.' }

    # A running copy would keep serving the old version.
    $base = 'http://127.0.0.1:5174'
    $health = $null
    try { $health = Invoke-RestMethod -UseBasicParsing "$base/api/health" -TimeoutSec 2 } catch { }
    if ($health -and $health.app -eq 'sfu-grade-hub') {
      Write-Host 'Stopping the copy that is running ...'
      try {
        Invoke-RestMethod -UseBasicParsing -Method Post -ContentType 'application/json' -Body '{}' "$base/api/shutdown" -TimeoutSec 5 | Out-Null
        Start-Sleep -Seconds 1
      } catch { Write-Host 'Could not stop it. Use Stop server in the app, then start it again.' }
    }

    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    # Remove old program files so none are left behind; .venv and .uv stay, so the next launch is quick.
    foreach ($old in 'scraper', 'dashboard\dist') {
      $path = Join-Path $dir $old
      if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    Get-ChildItem -LiteralPath $run.DirectoryName -Force | Copy-Item -Destination $dir -Recurse -Force
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }

  Write-Host "Installed in $dir"
  & (Join-Path $dir 'Launch-Windows.bat')
}
