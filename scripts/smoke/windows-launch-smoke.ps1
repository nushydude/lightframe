param(
  [string]$ExePath = "src-tauri/target/release/lightframe.exe",
  [string]$FixturePath = "test-corpus/fixtures/geometry-v1.jpg",
  [int]$TimeoutSeconds = 20,
  [switch]$AllowExistingLightFrame
)

$ErrorActionPreference = "Stop"

function Resolve-SmokePath {
  param([string]$Path)

  if ([System.IO.Path]::IsPathRooted($Path)) {
    return (Resolve-Path -LiteralPath $Path).Path
  }

  $repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "../..")).Path
  return (Resolve-Path -LiteralPath (Join-Path $repoRoot $Path)).Path
}

function Get-LightFrameCrashEvents {
  param([datetime]$StartTime)

  $providers = @("Application Error", "Windows Error Reporting")
  foreach ($provider in $providers) {
    Get-WinEvent -FilterHashtable @{
      LogName = "Application"
      ProviderName = $provider
      StartTime = $StartTime
    } -ErrorAction SilentlyContinue |
      Where-Object { $_.Message -match "lightframe\.exe|LightFrame" } |
      Select-Object -First 3
  }
}

function Format-CrashEvent {
  param($Event)

  $message = [string]$Event.Message
  $message = $message -replace "\s+", " "
  if ($message.Length -gt 500) {
    $message = $message.Substring(0, 500)
  }

  return $Event.TimeCreated.ToString("o") + " " + $Event.ProviderName + ": " + $message
}

function Remove-IsolatedRoot {
  param([string]$Path)

  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    return
  }

  for ($attempt = 1; $attempt -le 5; $attempt += 1) {
    try {
      Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
      return
    } catch {
      if ($attempt -eq 5) {
        Write-Warning "Failed to fully remove isolated smoke directory '$Path': $($_.Exception.Message)"
        return
      }
      Start-Sleep -Milliseconds 300
    }
  }
}

$resolvedExePath = Resolve-SmokePath $ExePath
$resolvedFixturePath = Resolve-SmokePath $FixturePath
$expectedFixtureName = [System.IO.Path]::GetFileName($resolvedFixturePath)

$existing = @(Get-Process -Name "lightframe" -ErrorAction SilentlyContinue)
if ($existing.Count -gt 0 -and -not $AllowExistingLightFrame) {
  $ids = ($existing | ForEach-Object { $_.Id }) -join ", "
  throw "LightFrame is already running (PID $ids). Close it or rerun with -AllowExistingLightFrame."
}

$isolatedRoot = Join-Path ([System.IO.Path]::GetTempPath()) "lightframe-smoke-$([guid]::NewGuid().ToString('N'))"
$isolatedDataDir = Join-Path $isolatedRoot "data"
$isolatedAppData = Join-Path $isolatedRoot "AppData"
$isolatedLocalAppData = Join-Path $isolatedRoot "LocalAppData"
$isolatedTemp = Join-Path $isolatedRoot "Temp"
$isolatedWebView2 = Join-Path $isolatedRoot "WebView2UserData"
$settingsPath = Join-Path $isolatedDataDir "settings.json"
$process = $null
$startedAt = Get-Date

try {
  New-Item -ItemType Directory -Force -Path $isolatedDataDir, $isolatedAppData, $isolatedLocalAppData, $isolatedTemp, $isolatedWebView2 | Out-Null

  $seedSettings = [ordered]@{
    theme = "dark"
    slideshow_interval_seconds = 4
    slideshow_direction = "forward"
    loop_slideshow = $false
    shuffle_slideshow = $false
    auto_fullscreen_on_slideshow = $true
    crop_save_mode = "copy"
    mouse_wheel_behavior = "zoom"
    default_fit_mode = "fit"
    remember_window_bounds = $true
    window_x = 48
    window_y = 48
    window_width = 1000
    window_height = 700
    last_window_display_key = $null
    window_bounds_by_display = @{}
    sort_order = "name"
    show_thumbnails = $true
    prompt_projector_grid_on_open = $true
    open_projector_in_grid_view = $false
    performance_mode = "balanced"
    auto_refresh_folder = $true
    update_channel = "stable"
    saved_view_presets = @("favorites", "rated4", "unreviewed")
    recent_folders = @()
    quick_destinations = @()
    pinned_toolbar_actions = @()
    persisted_marked_folders = @()
  }
  $settingsJson = $seedSettings | ConvertTo-Json -Depth 8
  $utf8NoBom = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText($settingsPath, $settingsJson, $utf8NoBom)

  Write-Host "Launching $resolvedExePath with fixture $resolvedFixturePath (isolated root: $isolatedRoot)"
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $resolvedExePath
  $startInfo.Arguments = "`"$resolvedFixturePath`""
  $startInfo.UseShellExecute = $false
  $startInfo.EnvironmentVariables["LIGHTFRAME_ISOLATED_DATA_DIR"] = $isolatedDataDir
  $startInfo.EnvironmentVariables["APPDATA"] = $isolatedAppData
  $startInfo.EnvironmentVariables["LOCALAPPDATA"] = $isolatedLocalAppData
  $startInfo.EnvironmentVariables["TEMP"] = $isolatedTemp
  $startInfo.EnvironmentVariables["TMP"] = $isolatedTemp
  $startInfo.EnvironmentVariables["WEBVIEW2_USER_DATA_FOLDER"] = $isolatedWebView2

  $process = [System.Diagnostics.Process]::Start($startInfo)
  if (-not $process) {
    throw "Failed to start LightFrame process at $resolvedExePath."
  }

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastTitle = ""
  $lastHandle = [IntPtr]::Zero

  while ((Get-Date) -lt $deadline) {
    $process.Refresh()
    if ($process.HasExited) {
      $crashes = @(Get-LightFrameCrashEvents -StartTime $startedAt)
      $crashText = if ($crashes.Count -gt 0) {
        ($crashes | ForEach-Object { Format-CrashEvent $_ }) -join "`n"
      } else {
        "No matching fresh Windows Error Reporting events found."
      }
      throw "LightFrame exited before showing a main window (exit code $($process.ExitCode)).`n$crashText"
    }

    $lastHandle = $process.MainWindowHandle
    $lastTitle = $process.MainWindowTitle
    if (
      $lastHandle -ne [IntPtr]::Zero -and
      $lastTitle -like "*$expectedFixtureName*" -and
      $lastTitle -like "*LightFrame*"
    ) {
      if (-not $process.Responding) {
        throw "LightFrame opened a main window but it is not responding."
      }

      $crashes = @(Get-LightFrameCrashEvents -StartTime $startedAt)
      if ($crashes.Count -gt 0) {
        $crashSummary = ($crashes | ForEach-Object { $_.TimeCreated.ToString("o") + " " + $_.ProviderName }) -join "; "
        throw "LightFrame opened, but fresh crash-reporting events were recorded: $crashSummary"
      }

      Write-Host "Smoke passed: PID $($process.Id), HWND $lastHandle, title '$lastTitle'."
      exit 0
    }

    Start-Sleep -Milliseconds 250
  }

  throw "Timed out after $TimeoutSeconds seconds waiting for LightFrame to open '$expectedFixtureName' via WebView2/IPC. Last HWND: $lastHandle, title: '$lastTitle'."
} finally {
  if ($process) {
    if (-not $process.HasExited) {
      try {
        if ($process.CloseMainWindow()) {
          [void]$process.WaitForExit(3000)
        }
      } catch {
        # Fall back to forced termination below.
      }
    }
    if (-not $process.HasExited) {
      Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      try {
        [void]$process.WaitForExit(3000)
      } catch {
        # Ignore wait errors on forced process exit.
      }
    }
    $process.Dispose()
  }

  Remove-IsolatedRoot -Path $isolatedRoot
}
