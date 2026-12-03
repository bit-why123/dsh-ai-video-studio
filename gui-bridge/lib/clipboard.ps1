<# clipboard.ps1 - read an image or a file list off the Windows clipboard.

Pure ASCII on purpose: PowerShell on a Chinese Windows decodes a BOM-less
UTF-8 .ps1 as GBK, which corrupts CJK literals. Keep comments in English here.

Why this exists: after Doubao generates an image, the context-menu item
"Download original" does NOT write a file anywhere, while "Copy" DOES put the
full 2048x1152 bitmap on the clipboard. So the reliable path is
right-click -> Copy -> clipboard -> save as PNG.

Modes (each prints one line of JSON on stdout):
  probe  -> {"ok":true,"hasImage":true,"hasFiles":false,"width":2048,"height":1152}
  image  -> {"ok":true,"method":"image","out":"...","bytes":5830523,"width":2048,"height":1152}
  files  -> {"ok":true,"method":"files","out":"<dir>","count":1,"files":["..."]}

Usage:
  powershell -File clipboard.ps1 -Mode probe
  powershell -File clipboard.ps1 -Mode image -Out D:\a\shot01.png
  powershell -File clipboard.ps1 -Mode files -Out D:\a\videos
#>

param(
  [ValidateSet('probe', 'image', 'files')]
  [string]$Mode = 'probe',
  [string]$Out = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Emit($obj) {
  ($obj | ConvertTo-Json -Compress -Depth 5) | Write-Output
  exit 0
}

try {
  if ($Mode -eq 'probe') {
    $hasImage = [System.Windows.Forms.Clipboard]::ContainsImage()
    $hasFiles = [System.Windows.Forms.Clipboard]::ContainsFileDropList()
    $w = 0
    $h = 0
    if ($hasImage) {
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($null -ne $img) { $w = $img.Width; $h = $img.Height; $img.Dispose() }
    }
    Emit @{ ok = $true; hasImage = $hasImage; hasFiles = $hasFiles; width = $w; height = $h }
  }

  if ($Mode -eq 'image') {
    if ([string]::IsNullOrWhiteSpace($Out)) { Emit @{ ok = $false; error = 'image mode needs -Out' } }

    if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($null -eq $img) { Emit @{ ok = $false; error = 'clipboard claims an image but GetImage returned null' } }

      $dir = [System.IO.Path]::GetDirectoryName($Out)
      if ($dir -and -not [System.IO.Directory]::Exists($dir)) {
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
      }

      $img.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      $w = $img.Width
      $h = $img.Height
      $img.Dispose()

      Emit @{
        ok = $true
        method = 'image'
        out = (Resolve-Path -LiteralPath $Out).Path
        bytes = (Get-Item -LiteralPath $Out).Length
        width = $w
        height = $h
      }
    }

    # Some apps put a file reference on the clipboard instead of a bitmap.
    if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
      $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
      Emit @{ ok = $false; method = 'files-only'; hasFiles = $true; files = @($files) }
    }

    Emit @{ ok = $false; method = 'none'; error = 'clipboard holds neither an image nor files' }
  }

  if ($Mode -eq 'files') {
    if (-not [System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
      Emit @{ ok = $false; method = 'none'; error = 'clipboard holds no files' }
    }
    $files = [System.Windows.Forms.Clipboard]::GetFileDropList()

    if ($Out) {
      if (-not [System.IO.Directory]::Exists($Out)) {
        [System.IO.Directory]::CreateDirectory($Out) | Out-Null
      }
      $copied = @()
      foreach ($f in $files) {
        if ([System.IO.File]::Exists($f)) {
          $dest = Join-Path $Out ([System.IO.Path]::GetFileName($f))
          Copy-Item -LiteralPath $f -Destination $dest -Force
          $copied += $dest
        }
      }
      Emit @{ ok = $true; method = 'files'; out = $Out; count = $copied.Count; files = $copied }
    }

    Emit @{ ok = $true; method = 'files'; count = @($files).Count; files = @($files) }
  }
}
catch {
  Emit @{ ok = $false; error = $_.Exception.Message }
}
