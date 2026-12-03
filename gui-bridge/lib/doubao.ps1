<#
  doubao.ps1 - UI automation for the Doubao desktop app (image / video / save).

  WHY THIS FILE IS PURE ASCII
  ---------------------------
  PowerShell on a Chinese Windows reads a BOM-less UTF-8 .ps1 as GBK, which
  turns CJK string literals into garbage (and sometimes into syntax errors).
  So every Chinese string below is built from [char]0xXXXX escapes. Keep it
  that way: no raw CJK characters in this file, ever.

  WHY COORDINATES AND NOT UIA
  ---------------------------
  Doubao is Electron. Its UIA tree exposes the title bar, the sidebar and the
  message text, but NOT the input box and NOT the skill bar. Verified: 395
  nodes, zero Edit controls. So:
    - Text queries (input hint, "your video is ready") go through UIA text.
    - Actions go through calibrated absolute screen coordinates.

  WHAT COUNTS AS A NEW IMAGE
  --------------------------
  The last generated image stays on the page, so "the biggest Image node" is
  always the OLD one after a new prompt. Every image node is therefore
  fingerprinted (element name + rect) BEFORE the prompt is sent, and only a
  node outside that set is accepted afterwards. waitImage accepts -Baseline
  (a JSON file written by the baseline action) so the two steps can be split.

  GOTCHAS LEARNED THE HARD WAY
    - Bring Doubao to the foreground before any right-click.
    - 'Download original' writes no file; 'Copy' puts the bitmap on the clipboard.
    - Minimised windows park at (-32000,-32000); restore and reposition first.
    - The image skill is a mode: once active it survives new conversations, so
      the hint text may read "describe your image" while you meant to chat.
#>

param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('status', 'focus', 'image', 'video', 'chat', 'say', 'waitImage', 'waitVideo', 'saveImage', 'calibrate', 'baseline')]
  [string]$Action,

  [string]$Text = '',
  [string]$TextFile = '',
  [string]$Out = '',
  [string]$Baseline = '',
  [int]$TimeoutSec = 180,
  [int]$PollMs = 2000,
  [int]$Handle = 656756
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

if (-not ('WbNative' -as [type])) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WbNative {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
}

[WbNative]::SetProcessDPIAware() | Out-Null

$UIA  = [System.Windows.Automation.AutomationElement]
$TS   = [System.Windows.Automation.TreeScope]
$CT   = [System.Windows.Automation.ControlType]
$Prop = [System.Windows.Automation.AutomationElementIdentifiers]

# Chinese labels, built from code points so this file stays ASCII-only.
$LBL_COPY     = [string][char]0x590D + [char]0x5236                                              # Copy
$HINT_CHAT    = [string][char]0x53D1 + [char]0x6D88 + [char]0x606F                                # "send a message"
$HINT_IMAGE   = [string][char]0x63CF + [char]0x8FF0 + [char]0x4F60 + [char]0x60F3 + [char]0x8981 + [char]0x7684 + [char]0x56FE + [char]0x7247   # "describe the image you want"
$HINT_VIDEO   = [string][char]0x63CF + [char]0x8FF0 + [char]0x4F60 + [char]0x60F3 + [char]0x8981 + [char]0x7684 + [char]0x89C6 + [char]0x9891   # "describe the video you want"
$LBL_VIDREADY = [string][char]0x4F60 + [char]0x7684 + [char]0x89C6 + [char]0x9891                    # "your video ..."
$LBL_FAILED   = [string][char]0x751F + [char]0x6210 + [char]0x5931 + [char]0x8D25                    # "... generation failed"

# Calibration table (absolute screen coordinates at a maximised window).
$CAL = @{
  editX     = 632
  editY     = 1304
  barY      = 1476
  imageBtnX = 806
  videoBtnX = 1190
  chatBtnX  = 790
  menuCopyX = 90
  menuCopyY = 45
}

function Out-Json($obj) {
  ($obj | ConvertTo-Json -Compress -Depth 6) | Write-Output
  exit 0
}

function Out-Fail($msg, $extra = @{}) {
  $o = @{ ok = $false; error = [string]$msg }
  foreach ($k in $extra.Keys) { $o[$k] = $extra[$k] }
  Out-Json $o
}

function Get-Win {
  $h = [IntPtr]$Handle
  $r = New-Object WbNative+RECT
  if (-not [WbNative]::GetWindowRect($h, [ref]$r)) { return $null }
  if (($r.Right - $r.Left) -le 0) { return $null }
  return @{
    handle = $h
    left   = $r.Left
    top    = $r.Top
    width  = $r.Right - $r.Left
    height = $r.Bottom - $r.Top
  }
}

function Restore-Win {
  $h = [IntPtr]$Handle
  if ([WbNative]::IsIconic($h)) { [WbNative]::ShowWindow($h, 9) | Out-Null }
  [WbNative]::ShowWindow($h, 5) | Out-Null

  $w = Get-Win
  if ($null -ne $w -and ($w.left -lt -1000 -or $w.top -lt -1000)) {
    [WbNative]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 1400, 900, 0x0040) | Out-Null
    Start-Sleep -Milliseconds 600
  }

  [WbNative]::BringWindowToTop($h) | Out-Null
  [WbNative]::SetForegroundWindow($h) | Out-Null
  Start-Sleep -Milliseconds 250
}

function Invoke-Click([int]$x, [int]$y) {
  [WbNative]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 90
  [WbNative]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 70
  [WbNative]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 260
}

function Invoke-RightClick([int]$x, [int]$y) {
  [WbNative]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 90
  [WbNative]::mouse_event(0x0008, 0, 0, 0, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 70
  [WbNative]::mouse_event(0x0010, 0, 0, 0, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 450
}

function Get-Root {
  $w = Get-Win
  if ($null -eq $w) { Out-Fail 'doubao window not found' }
  return $UIA::FromHandle($w.handle)
}

function Get-AllNodes($root) {
  return $root.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}

function Find-Elem($root, [string]$name) {
  $c = New-Object System.Windows.Automation.PropertyCondition($Prop::NameProperty, $name)
  return $root.FindFirst($TS::Descendants, $c)
}

# Doubao appends a stray quote to some hint strings, so match by prefix.
function Find-Prefix($root, [string]$prefix) {
  foreach ($e in (Get-AllNodes $root)) {
    $n = $e.Current.Name
    if ($n -and $n.StartsWith($prefix)) { return $e }
  }
  return $null
}

function Get-InputHint($root) {
  if ($null -ne (Find-Prefix $root $HINT_IMAGE)) { return 'image' }
  if ($null -ne (Find-Prefix $root $HINT_VIDEO)) { return 'video' }
  if ($null -ne (Find-Prefix $root $HINT_CHAT))  { return 'chat' }
  return ''
}

function Send-ClipText([string]$t) {
  [System.Windows.Forms.Clipboard]::SetText($t)
  Start-Sleep -Milliseconds 180
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 320
}

function Send-Enter { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}'); Start-Sleep -Milliseconds 350 }
function Send-Esc   { [System.Windows.Forms.SendKeys]::SendWait('{ESC}');   Start-Sleep -Milliseconds 220 }

function Save-ClipImage([string]$dest) {
  if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { return $false }
  $img = [System.Windows.Forms.Clipboard]::GetImage()
  if ($null -eq $img) { return $false }
  $dir = [System.IO.Path]::GetDirectoryName($dest)
  if ($dir -and -not [System.IO.Directory]::Exists($dir)) {
    [System.IO.Directory]::CreateDirectory($dir) | Out-Null
  }
  $img.Save($dest, [System.Drawing.Imaging.ImageFormat]::Png)
  $img.Dispose()
  return $true
}

# Every picture currently on the page, newest first by vertical position.
function Get-ImageRects($root) {
  $ic = New-Object System.Windows.Automation.PropertyCondition($Prop::ControlTypeProperty, $CT::Image)
  $imgs = $root.FindAll($TS::Descendants, $ic)
  $list = @()
  foreach ($im in $imgs) {
    $r = $im.Current.BoundingRectangle
    if ($r.Width -lt 300 -or $r.Height -lt 150) { continue }
    if ($r.Width -gt 1400) { continue }
    $list += [pscustomobject]@{
      x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height
      key = ([int]$r.X).ToString() + 'x' + ([int]$r.Y).ToString() + 'x' + ([int]$r.Width).ToString() + 'x' + ([int]$r.Height).ToString()
    }
  }
  return $list
}

# The newest picture that is NOT in the baseline set (or the newest overall).
function Find-NewImage($root, [string[]]$baseline) {
  $all = @(Get-ImageRects $root)
  if ($all.Count -eq 0) { return $null }
  $fresh = @($all | Where-Object { $baseline -notcontains $_.key })
  if ($fresh.Count -gt 0) {
    return ($fresh | Sort-Object -Property y -Descending | Select-Object -First 1)
  }
  return $null
}

function Read-Baseline([string]$path) {
  if ([string]::IsNullOrWhiteSpace($path) -or -not [System.IO.File]::Exists($path)) { return @() }
  $raw = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
  if ([string]::IsNullOrWhiteSpace($raw)) { return @() }
  try {
    $obj = $raw | ConvertFrom-Json
    return @($obj.keys)
  } catch {
    return @()
  }
}

function Set-Skill([string]$skill) {
  Restore-Win
  $root = Get-Root
  $cur = Get-InputHint $root
  if ($cur -eq $skill) { return @{ ok = $true; skill = $skill; already = $true } }

  $bx = $CAL.chatBtnX
  if ($skill -eq 'image') { $bx = $CAL.imageBtnX }
  if ($skill -eq 'video') { $bx = $CAL.videoBtnX }
  Invoke-Click $bx $CAL.barY
  Start-Sleep -Milliseconds 900

  $root = Get-Root
  $after = Get-InputHint $root
  if ($after -ne $skill) {
    Out-Fail ('skill switch failed (now: ' + $after + ')') @{ expected = $skill; actual = $after }
  }
  return @{ ok = $true; skill = $skill; via = 'skill-bar' }
}

# ------------------------------------------------------------------ actions

if ($Action -eq 'status') {
  Restore-Win
  $w = Get-Win
  if ($null -eq $w) { Out-Fail 'doubao window not found' }
  $root = $UIA::FromHandle($w.handle)
  $all = Get-AllNodes $root
  Out-Json @{
    ok        = $true
    handle    = $Handle
    rect      = @{ left = $w.left; top = $w.top; width = $w.width; height = $w.height }
    minimized = [WbNative]::IsIconic([IntPtr]$Handle)
    uiaNodes  = $all.Count
    skill     = (Get-InputHint $root)
    images    = @(Get-ImageRects $root).Count
  }
}

if ($Action -eq 'focus') {
  Restore-Win
  $w = Get-Win
  Out-Json @{ ok = $true; handle = $Handle; width = $w.width; height = $w.height }
}

if ($Action -eq 'calibrate') {
  Restore-Win
  $w = Get-Win
  $root = Get-Root
  $imgs = @(Get-ImageRects $root)
  Out-Json @{
    ok     = $true
    window = @{ left = $w.left; top = $w.top; width = $w.width; height = $w.height }
    hint   = (Get-InputHint $root)
    images = $imgs
  }
}

# Snapshot the pictures on the page so waitImage can tell a NEW one from an OLD one.
if ($Action -eq 'baseline') {
  if ([string]::IsNullOrWhiteSpace($Baseline)) { Out-Fail 'baseline needs -Baseline <file>' }
  Restore-Win
  $root = Get-Root
  $imgs = @(Get-ImageRects $root)
  $dir = [System.IO.Path]::GetDirectoryName($Baseline)
  if ($dir -and -not [System.IO.Directory]::Exists($dir)) {
    [System.IO.Directory]::CreateDirectory($dir) | Out-Null
  }
  $payload = @{ keys = @($imgs | ForEach-Object { $_.key }); at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress -Depth 4
  [System.IO.File]::WriteAllText($Baseline, $payload, (New-Object System.Text.UTF8Encoding($false)))
  Out-Json @{ ok = $true; baseline = $Baseline; count = $imgs.Count }
}

if ($Action -eq 'image') { Out-Json (Set-Skill 'image') }
if ($Action -eq 'video') { Out-Json (Set-Skill 'video') }
if ($Action -eq 'chat')  { Out-Json (Set-Skill 'chat') }

if ($Action -eq 'say') {
  $payload = $Text
  if ($TextFile) {
    $payload = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
  }
  if ([string]::IsNullOrWhiteSpace($payload)) { Out-Fail 'say needs -Text or -TextFile' }

  Restore-Win
  # Click the placeholder text itself: left aligned, vertically centred, and it
  # never opens the aspect-ratio or model popovers the way the toolbar does.
  Invoke-Click ($CAL.editX + 80) ($CAL.editY + 20)
  Start-Sleep -Milliseconds 280
  Send-ClipText $payload
  Start-Sleep -Milliseconds 320
  Send-Enter
  Out-Json @{ ok = $true; chars = $payload.Length }
}

if ($Action -eq 'saveImage') {
  if ([string]::IsNullOrWhiteSpace($Out)) { Out-Fail 'saveImage needs -Out' }
  if (Save-ClipImage $Out) {
    Out-Json @{ ok = $true; out = (Resolve-Path -LiteralPath $Out).Path; bytes = (Get-Item -LiteralPath $Out).Length }
  }
  Out-Fail 'clipboard holds no image'
}

if ($Action -eq 'waitImage') {
  $baselineKeys = Read-Baseline $Baseline
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $round = 0
  $sawAny = $false
  while ((Get-Date) -lt $deadline) {
    $round++
    Restore-Win
    Start-Sleep -Milliseconds $PollMs

    $root = Get-Root
    $target = Find-NewImage $root $baselineKeys
    if ($null -eq $target) { continue }
    $sawAny = $true

    $cx = [int]($target.x + $target.w / 2)
    $cy = [int]($target.y + $target.h / 2)

    [System.Windows.Forms.Clipboard]::Clear()
    Invoke-RightClick $cx $cy
    Start-Sleep -Milliseconds 700

    # The menu is drawn inside the page, so UIA usually cannot see it. Click by
    # offset, which is where 'Copy' always sits relative to the right-click point.
    $copyItem = Find-Elem (Get-Root) $LBL_COPY
    if ($null -ne $copyItem) {
      $cr = $copyItem.Current.BoundingRectangle
      if ($cr.Width -gt 0) {
        Invoke-Click ([int]($cr.X + $cr.Width / 2)) ([int]($cr.Y + $cr.Height / 2))
      } else {
        Invoke-Click ($cx + $CAL.menuCopyX) ($cy + $CAL.menuCopyY)
      }
    } else {
      Invoke-Click ($cx + $CAL.menuCopyX) ($cy + $CAL.menuCopyY)
    }
    Start-Sleep -Milliseconds 1000

    if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      $iw = $img.Width
      $ih = $img.Height
      $img.Dispose()

      if ([string]::IsNullOrWhiteSpace($Out)) {
        Out-Json @{ ok = $true; width = $iw; height = $ih; rounds = $round; rect = $target.key }
      }
      if (Save-ClipImage $Out) {
        Out-Json @{
          ok     = $true
          out    = (Resolve-Path -LiteralPath $Out).Path
          bytes  = (Get-Item -LiteralPath $Out).Length
          width  = $iw
          height = $ih
          rounds = $round
          rect   = $target.key
        }
      }
    }
    Send-Esc
  }
  Out-Fail ('no image after ' + $TimeoutSec + 's') @{ rounds = $round; baseline = $baselineKeys.Count; sawAny = $sawAny }
}

if ($Action -eq 'waitVideo') {
  Restore-Win
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $round = 0
  while ((Get-Date) -lt $deadline) {
    $round++
    Start-Sleep -Milliseconds $PollMs
    $root = Get-Root

    if ($null -ne (Find-Elem $root $LBL_FAILED)) {
      Out-Fail 'doubao reported a generation failure' @{ round = $round }
    }
    if ($null -ne (Find-Prefix $root $LBL_VIDREADY)) {
      Out-Json @{ ok = $true; status = 'ready'; round = $round }
    }
  }
  Out-Fail ('no video after ' + $TimeoutSec + 's') @{ rounds = $round }
}

Out-Fail ('unknown action: ' + $Action)
