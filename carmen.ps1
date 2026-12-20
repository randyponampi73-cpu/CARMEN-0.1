<#
.SYNOPSIS
  CARMEN — Full Capability Docker Management & Installer CLI (Windows 10/11 PowerShell 5.1+ / 7+)

.DESCRIPTION
  Automates installation, configuration, startup, updates, verified backups/restores,
  and lifecycle management of CARMEN using Docker Desktop and Docker Compose while
  preserving 100% of CARMEN's capabilities and least-privilege security controls.

.EXAMPLE
  .\install.ps1
  .\carmen.ps1 install -WithRedis
  .\carmen.ps1 status
  .\carmen.ps1 backup
  .\carmen.ps1 restore .\backups\carmen-backup-20260101-120000 -ConfirmAction
  .\carmen.ps1 update
#>

[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$Command = "help",

  [Parameter(Position = 1)]
  [string]$Target = "",

  [string]$EnvFile = "",
  [string]$ProjectName = "",
  [string]$Domain = "",
  [string]$HttpPort = "",
  [string]$HttpsPort = "",
  [string]$PreviewPort = "",
  [switch]$WithRedis,
  [switch]$WithPgBouncer,
  [switch]$WithRemoteRunner,
  [switch]$SkipNetworkCheck,
  [switch]$SkipResourceCheck,
  [switch]$SkipPull,
  [switch]$NoBuild,
  [string]$BackupDir = "",
  [string]$Label = "",
  [switch]$Follow,
  [int]$Tail = 100,
  [Alias("Confirm")]
  [switch]$ConfirmAction,
  [switch]$PurgeData,
  [switch]$ConfirmPurgeData
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$OrigPwd = (Get-Location).Path
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

if ([string]::IsNullOrWhiteSpace($EnvFile)) {
  if ($env:CARMEN_ENV_FILE) {
    $EnvFile = $env:CARMEN_ENV_FILE
  } else {
    $EnvFile = Join-Path $ScriptDir ".env"
  }
} elseif (-not [System.IO.Path]::IsPathRooted($EnvFile)) {
  $EnvFile = Join-Path $OrigPwd $EnvFile
}

if (-not [string]::IsNullOrWhiteSpace($BackupDir) -and -not [System.IO.Path]::IsPathRooted($BackupDir)) {
  $BackupDir = Join-Path $OrigPwd $BackupDir
}

if ([string]::IsNullOrWhiteSpace($ProjectName) -and $env:COMPOSE_PROJECT_NAME) {
  $ProjectName = $env:COMPOSE_PROJECT_NAME
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# ── Native Command Helpers (PS 5.1 safe under $ErrorActionPreference = "Stop") ─
function Invoke-NativeQuiet([string]$Exe, [string[]]$NativeArgs) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Exe @NativeArgs *> $null
    return $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

function Invoke-NativeCapture([string]$Exe, [string[]]$NativeArgs) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = & $Exe @NativeArgs 2>$null
    return [PSCustomObject]@{
      ExitCode = $LASTEXITCODE
      Output   = ($out -join "`n")
    }
  } finally {
    $ErrorActionPreference = $prevPref
  }
}

# ── Output Helpers (NEVER print secrets) ──────────────────────────────────────
function Write-Info([string]$Msg) { Write-Host "[CARMEN] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[  OK  ] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[ WARN ] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERROR ] $Msg" -ForegroundColor Red }
function Write-Step([string]$Msg) { Write-Host "`n==> $Msg" -ForegroundColor White }

function Stop-WithError([string]$Msg, [string]$Recovery = "") {
  Write-Err $Msg
  if (-not [string]::IsNullOrWhiteSpace($Recovery)) {
    Write-Host "Recovery: $Recovery" -ForegroundColor Yellow
  }
  exit 1
}

function Show-Help {
  @"
CARMEN — Full Capability Docker Management CLI (Windows PowerShell)

Usage:
  .\carmen.ps1 <command> [options]

Commands:
  install                     Full automated, idempotent installation (6-stage workflow)
  start                       Start CARMEN services and wait until healthy
  stop                        Gracefully stop CARMEN services
  restart                     Gracefully restart CARMEN services and verify health
  update                      Back up data, optionally pull updates, rebuild, migrate, and restart
  status                      Show service health, ports, and /api/health status
  logs [service]              Show logs (use -Follow and -Tail N)
  backup                      Create verified PostgreSQL + carmen_data backup with SHA-256
  restore <backup_dir>        Restore from a verified backup directory (requires -ConfirmAction)
  uninstall                   Remove containers & networks (data preserved unless -PurgeData)

Options:
  -EnvFile <path>             Path to environment file (default: .\.env)
  -ProjectName <name>         Docker Compose project name override
  -Domain <domain>            Public domain for automatic HTTPS (e.g. carmen.example.com)
  -HttpPort <port>            Host HTTP port mapped to Caddy :80 (default: 80)
  -HttpsPort <port>           Host HTTPS port mapped to Caddy :443 (default: 443)
  -PreviewPort <port>         Host Preview port mapped to Caddy :8443 (default: 8443)
  -WithRedis                  Enable optional Redis profile
  -WithPgBouncer              Enable optional PgBouncer profile
  -WithRemoteRunner           Enable optional isolated RemoteRunner profile
  -SkipNetworkCheck           Skip outbound Docker Hub connectivity check
  -SkipResourceCheck          Skip minimum RAM/disk check
  -SkipPull                   Skip 'git pull' during update
  -NoBuild                    Skip rebuilding the app Docker image
  -BackupDir <path>           Backup output root directory (default: .\backups)
  -Label <name>               Optional label appended to backup folder name
  -Follow                     Follow live logs
  -Tail <N>                   Number of log lines (default: 100)
  -ConfirmAction              Confirm destructive restore operation
  -PurgeData                  Also remove persistent Docker volumes on uninstall
  -ConfirmPurgeData           Non-interactive confirmation for -PurgeData

Examples:
  .\install.ps1
  .\carmen.ps1 install -WithRedis
  .\carmen.ps1 status
  .\carmen.ps1 backup
  .\carmen.ps1 restore .\backups\carmen-backup-20260101-120000 -ConfirmAction
  .\carmen.ps1 update
"@ | Write-Host
}

# ── Secret & .env Helpers ─────────────────────────────────────────────────────
function New-HexSecret([int]$ByteCount = 32) {
  $bytes = New-Object byte[] $ByteCount
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  return ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}

function Set-RestrictiveAcl([string]$PathToLock) {
  try {
    if (Get-Command icacls.exe -ErrorAction SilentlyContinue) {
      $user = "$env:USERDOMAIN\$env:USERNAME"
      if (Test-Path $PathToLock -PathType Container) {
        [void](Invoke-NativeQuiet "icacls.exe" @($PathToLock, "/inheritance:r", "/grant:r", "${user}:(OI)(CI)F", "/grant:r", "SYSTEM:(OI)(CI)F"))
      } else {
        [void](Invoke-NativeQuiet "icacls.exe" @($PathToLock, "/inheritance:r", "/grant:r", "${user}:F", "/grant:r", "SYSTEM:F"))
      }
    }
  } catch {
    Write-Warn "Could not tighten Windows ACL on $PathToLock; verify file permissions manually."
  }
}

function Read-EnvValue([string]$Key, [string]$Path) {
  if (-not (Test-Path $Path)) { return "" }
  $lines = [System.IO.File]::ReadAllLines($Path, $Utf8NoBom)
  $val = ""
  foreach ($line in $lines) {
    if ($line -match "^\s*$([regex]::Escape($Key))=(.*)$") {
      $val = $Matches[1].TrimEnd("`r")
    }
  }
  if ($val.Length -ge 2) {
    if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
      $val = $val.Substring(1, $val.Length - 2)
    }
  }
  return $val
}

function Set-EnvValue([string]$Key, [string]$Value, [string]$Path) {
  $lines = New-Object System.Collections.Generic.List[string]
  $replaced = $false
  if (Test-Path $Path) {
    foreach ($l in [System.IO.File]::ReadAllLines($Path, $Utf8NoBom)) {
      if ($l -match "^\s*$([regex]::Escape($Key))=") {
        if (-not $replaced) {
          $lines.Add("$Key=$Value")
          $replaced = $true
        }
        continue
      }
      $lines.Add($l)
    }
  }
  if (-not $replaced) {
    $lines.Add("$Key=$Value")
  }
  $content = ($lines -join "`n") + "`n"
  [System.IO.File]::WriteAllText($Path, $content, $Utf8NoBom)
  Set-RestrictiveAcl $Path
}

function Test-PlaceholderSecret([string]$Val) {
  if ([string]::IsNullOrWhiteSpace($Val)) { return $true }
  $lower = $Val.ToLowerInvariant()
  if ($lower -match "change[-_]?me|replace[-_]?me|your[-_]?(secret|key|password)|ganti[-_]?dengan") { return $true }
  if ($lower -match "^(example|secret|password|test|dummy|default|123456)") { return $true }
  $distinct = @($Val.ToCharArray() | Select-Object -Unique).Count
  if ($distinct -lt 6) { return $true }
  return $false
}

function Test-ValidPort([string]$PortStr) {
  $p = 0
  return ([int]::TryParse($PortStr, [ref]$p) -and $p -ge 1 -and $p -le 65535)
}

function Test-PortInUse([int]$Port) {
  try {
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($ep in $listeners) {
      if ($ep.Port -eq $Port) { return $true }
    }
    return $false
  } catch {
    return $false
  }
}

function Test-PortOwnedByCarmen([int]$Port) {
  $cid = (Invoke-ComposeCapture @("ps", "-q", "caddy")).Trim()
  if ([string]::IsNullOrWhiteSpace($cid)) { return $false }
  $res = Invoke-NativeCapture "docker" @("port", $cid)
  if ($res.ExitCode -ne 0) { return $false }
  return $res.Output -match ":$Port(\r|\n|$)"
}

function Find-FreePort([int[]]$Candidates) {
  foreach ($p in $Candidates) {
    if (-not (Test-PortInUse $p)) { return $p }
  }
  return 0
}

# ── Docker & Compose Helpers ──────────────────────────────────────────────────
function Test-DockerPrereqs {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Stop-WithError "Docker is not installed or not on PATH." `
      "Install Docker Desktop for Windows (https://docs.docker.com/desktop/install/windows-install/), enable WSL 2, and re-run .\install.ps1."
  }
  if ((Invoke-NativeQuiet "docker" @("info")) -ne 0) {
    Stop-WithError "Docker Desktop daemon is not running." `
      "Open Docker Desktop from the Start Menu, wait until the engine shows 'Running', and re-run .\install.ps1."
  }
  if ((Invoke-NativeQuiet "docker" @("compose", "version")) -ne 0) {
    Stop-WithError "Docker Compose v2 ('docker compose') is unavailable." `
      "Update Docker Desktop to the latest version and retry."
  }
  $dVer = ((Invoke-NativeCapture "docker" @("--version")).Output -split "`n" | Select-Object -First 1).Trim()
  $cVer = ((Invoke-NativeCapture "docker" @("compose", "version")).Output -split "`n" | Select-Object -First 1).Trim()
  Write-Ok "Docker and Docker Compose are available ($dVer; $cVer)."
}

function Test-SystemResources {
  if ($SkipResourceCheck) {
    Write-Warn "Skipping RAM and disk checks (-SkipResourceCheck)."
    return
  }
  try {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    $memMb = [int][math]::Floor($os.TotalVisibleMemorySize / 1024)
    if ($memMb -lt 1024) {
      Stop-WithError "Detected only $memMb MB RAM (minimum 1024 MB required; 4096 MB+ recommended)." `
        "Close memory-intensive apps or pass -SkipResourceCheck to override."
    } elseif ($memMb -lt 2048) {
      Write-Warn "Detected $memMb MB RAM. 4 GB+ RAM is recommended for Chromium browser verification and sandboxes."
    } else {
      Write-Ok "Available system memory: $memMb MB."
    }
  } catch {
    Write-Warn "Could not detect system RAM automatically; continuing."
  }

  try {
    $driveName = (Split-Path -Qualifier $ScriptDir).TrimEnd(":")
    $drive = Get-PSDrive -Name $driveName -ErrorAction Stop
    $freeMb = [int][math]::Floor($drive.Free / 1MB)
    if ($freeMb -lt 2048) {
      Stop-WithError "Only $freeMb MB free disk space on drive ${driveName}: (minimum 2048 MB required; 5 GB+ recommended)." `
        "Free disk space or run 'docker system prune', or pass -SkipResourceCheck to override."
    } elseif ($freeMb -lt 5120) {
      Write-Warn "Free disk space on ${driveName}: is $freeMb MB (5 GB+ recommended)."
    } else {
      Write-Ok "Available disk space on ${driveName}:: $freeMb MB."
    }
  } catch {
    Write-Warn "Could not detect free disk space automatically; continuing."
  }
}

function Test-NetworkConnectivity {
  if ($SkipNetworkCheck) {
    Write-Warn "Skipping outbound network check (-SkipNetworkCheck)."
    return
  }
  $hasPg = ((Invoke-NativeQuiet "docker" @("image", "inspect", "postgres:16-alpine")) -eq 0)
  $hasCaddy = ((Invoke-NativeQuiet "docker" @("image", "inspect", "caddy:2-alpine")) -eq 0)
  $hasNode = ((Invoke-NativeQuiet "docker" @("image", "inspect", "node:22-bookworm-slim")) -eq 0)
  if ($hasPg -and $hasCaddy -and $hasNode) {
    Write-Ok "Required Docker base images are already cached locally."
    return
  }
  try {
    $req = [System.Net.WebRequest]::Create("https://registry-1.docker.io/v2/")
    $req.Timeout = 8000
    $req.Method = "HEAD"
    try {
      $resp = $req.GetResponse()
      $resp.Close()
      Write-Ok "Network connectivity to Docker Hub verified."
    } catch [System.Net.WebException] {
      if ($_.Exception.Response -and ([int]$_.Exception.Response.StatusCode -in 200, 401)) {
        Write-Ok "Network connectivity to Docker Hub verified."
      } else {
        Write-Warn "Could not reach Docker Hub directly. Continuing in case a mirror/proxy or local cache is configured."
      }
    }
  } catch {
    Write-Warn "Could not probe Docker Hub connectivity. Continuing..."
  }
}

function Get-ComposeBaseArgs {
  $argsList = New-Object System.Collections.Generic.List[string]
  $argsList.Add("compose")
  if (-not [string]::IsNullOrWhiteSpace($ProjectName)) {
    $argsList.Add("-p")
    $argsList.Add($ProjectName)
  }
  if (Test-Path $EnvFile) {
    $argsList.Add("--env-file")
    $argsList.Add($EnvFile)
  }
  $envRedis = Read-EnvValue "REDIS_URL" $EnvFile
  $envPgBouncer = Read-EnvValue "PGBOUNCER_ENABLED" $EnvFile
  $envAdapter = Read-EnvValue "CARMEN_RUNTIME_ADAPTER" $EnvFile

  if ($WithRedis -or ($envRedis -match "://redis:|@redis:")) {
    $argsList.Add("--profile")
    $argsList.Add("redis")
  }
  if ($WithPgBouncer -or $envPgBouncer -eq "1" -or $envPgBouncer -eq "true") {
    $argsList.Add("--profile")
    $argsList.Add("pgbouncer")
  }
  if ($WithRemoteRunner -or $envAdapter -eq "remote-runner") {
    $argsList.Add("--profile")
    $argsList.Add("remote-runner")
  }
  return $argsList
}

function Invoke-Compose([string[]]$SubArgs) {
  $prevEnv = $env:CARMEN_ENV_FILE
  $prevPref = $ErrorActionPreference
  $env:CARMEN_ENV_FILE = $EnvFile
  $ErrorActionPreference = "Continue"
  try {
    $allArgs = Get-ComposeBaseArgs
    foreach ($a in $SubArgs) { $allArgs.Add($a) }
    & docker @allArgs
    if ($LASTEXITCODE -ne 0) {
      throw "docker $($allArgs -join ' ') failed with exit code $LASTEXITCODE"
    }
  } finally {
    $ErrorActionPreference = $prevPref
    $env:CARMEN_ENV_FILE = $prevEnv
  }
}

function Invoke-ComposeCapture([string[]]$SubArgs) {
  $prevEnv = $env:CARMEN_ENV_FILE
  $env:CARMEN_ENV_FILE = $EnvFile
  try {
    $allArgs = Get-ComposeBaseArgs
    foreach ($a in $SubArgs) { $allArgs.Add($a) }
    $res = Invoke-NativeCapture "docker" $allArgs.ToArray()
    return $res.Output
  } finally {
    $env:CARMEN_ENV_FILE = $prevEnv
  }
}

function Get-ComposeProjectName {
  if (-not [string]::IsNullOrWhiteSpace($ProjectName)) { return $ProjectName }
  $base = (Split-Path -Leaf $ScriptDir).ToLowerInvariant()
  return ($base -replace "[^a-z0-9_-]", "")
}

function Get-VolumeName([string]$Logical) {
  $proj = Get-ComposeProjectName
  if ($Logical -eq "carmen_data") {
    $cid = ((Invoke-ComposeCapture @("ps", "-aq", "app")) -split "`n" | Select-Object -First 1).Trim()
    if (-not [string]::IsNullOrWhiteSpace($cid)) {
      $res = Invoke-NativeCapture "docker" @("inspect", "-f", "{{json .Mounts}}", $cid)
      if ($res.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($res.Output)) {
        try {
          $mounts = $res.Output | ConvertFrom-Json
          foreach ($m in @($mounts)) {
            if ($m.Destination -eq "/app/data" -and -not [string]::IsNullOrWhiteSpace($m.Name)) {
              return $m.Name.Trim()
            }
          }
        } catch {
          # fall through to default naming
        }
      }
    }
  }
  return "${proj}_${Logical}"
}

# ── Environment Preparation & Validation ──────────────────────────────────────
function Initialize-EnvFile {
  $createdFresh = $false
  if (-not (Test-Path $EnvFile)) {
    $examplePath = Join-Path $ScriptDir ".env.example"
    if (-not (Test-Path $examplePath)) {
      Stop-WithError ".env.example is missing in $ScriptDir."
    }
    $parent = Split-Path -Parent $EnvFile
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $exampleText = [System.IO.File]::ReadAllText($examplePath, $Utf8NoBom)
    [System.IO.File]::WriteAllText($EnvFile, $exampleText, $Utf8NoBom)
    Set-RestrictiveAcl $EnvFile
    $createdFresh = $true
    Write-Ok "Created $(Split-Path -Leaf $EnvFile) from .env.example with restricted owner-only ACL."
  } else {
    Set-RestrictiveAcl $EnvFile
    Write-Ok "Preserving existing environment file: $EnvFile (existing user settings and secrets will not be overwritten)."
  }

  $pgUser = Read-EnvValue "POSTGRES_USER" $EnvFile
  if ([string]::IsNullOrWhiteSpace($pgUser)) { $pgUser = "carmen"; Set-EnvValue "POSTGRES_USER" $pgUser $EnvFile }

  $pgDb = Read-EnvValue "POSTGRES_DB" $EnvFile
  if ([string]::IsNullOrWhiteSpace($pgDb)) { $pgDb = "carmen"; Set-EnvValue "POSTGRES_DB" $pgDb $EnvFile }

  $pgPass = Read-EnvValue "POSTGRES_PASSWORD" $EnvFile
  if ([string]::IsNullOrWhiteSpace($pgPass)) {
    $pgPass = New-HexSecret 24
    Set-EnvValue "POSTGRES_PASSWORD" $pgPass $EnvFile
    Write-Ok "Generated strong random POSTGRES_PASSWORD (stored in env file, not displayed)."
  }

  $encSecret = Read-EnvValue "ENCRYPTION_SECRET" $EnvFile
  if ([string]::IsNullOrWhiteSpace($encSecret)) {
    $encSecret = New-HexSecret 32
    Set-EnvValue "ENCRYPTION_SECRET" $encSecret $EnvFile
    Write-Ok "Generated strong random ENCRYPTION_SECRET (stored in env file, not displayed)."
  }

  $sessSecret = Read-EnvValue "SESSION_SECRET" $EnvFile
  if ([string]::IsNullOrWhiteSpace($sessSecret)) {
    $sessSecret = New-HexSecret 32
    Set-EnvValue "SESSION_SECRET" $sessSecret $EnvFile
    Write-Ok "Generated strong random SESSION_SECRET (stored in env file, not displayed)."
  }

  $prevSecret = Read-EnvValue "PREVIEW_TOKEN_SECRET" $EnvFile
  if ([string]::IsNullOrWhiteSpace($prevSecret)) {
    $prevSecret = New-HexSecret 32
    Set-EnvValue "PREVIEW_TOKEN_SECRET" $prevSecret $EnvFile
    Write-Ok "Generated strong random PREVIEW_TOKEN_SECRET (stored in env file, not displayed)."
  }

  Set-EnvValue "CARMEN_DB_DRIVER" "postgres" $EnvFile
  $dbUrl = Read-EnvValue "DATABASE_URL" $EnvFile
  if ([string]::IsNullOrWhiteSpace($dbUrl)) {
    $dbUrl = "postgresql://${pgUser}:${pgPass}@postgres:5432/${pgDb}"
    Set-EnvValue "DATABASE_URL" $dbUrl $EnvFile
    Write-Ok "Configured DATABASE_URL for internal PostgreSQL 16 container."
  }

  if ($dbUrl -match "@(postgres|pgbouncer):") {
    if ([string]::IsNullOrWhiteSpace((Read-EnvValue "PGSSLMODE" $EnvFile))) {
      Set-EnvValue "PGSSLMODE" "disable" $EnvFile
    }
    if ([string]::IsNullOrWhiteSpace((Read-EnvValue "PGSSL_ALLOW_INSECURE_IN_PROD" $EnvFile))) {
      Set-EnvValue "PGSSL_ALLOW_INSECURE_IN_PROD" "1" $EnvFile
    }
  }

  if ($WithRedis) {
    if ([string]::IsNullOrWhiteSpace((Read-EnvValue "REDIS_URL" $EnvFile))) {
      Set-EnvValue "REDIS_URL" "redis://redis:6379" $EnvFile
      Write-Ok "Configured REDIS_URL=redis://redis:6379 for Redis profile."
    }
  }

  if ($WithPgBouncer) {
    Set-EnvValue "PGBOUNCER_ENABLED" "1" $EnvFile
    if ([string]::IsNullOrWhiteSpace((Read-EnvValue "DIRECT_URL" $EnvFile))) {
      Set-EnvValue "DIRECT_URL" "postgresql://${pgUser}:${pgPass}@postgres:5432/${pgDb}" $EnvFile
    }
    if ($dbUrl -match "@postgres:5432/") {
      Set-EnvValue "DATABASE_URL" "postgresql://${pgUser}:${pgPass}@pgbouncer:5432/${pgDb}" $EnvFile
    }
  }

  if ($WithRemoteRunner) {
    if ([string]::IsNullOrWhiteSpace((Read-EnvValue "CARMEN_REMOTE_RUNTIME_TOKEN" $EnvFile))) {
      Set-EnvValue "CARMEN_REMOTE_RUNTIME_TOKEN" (New-HexSecret 24) $EnvFile
      Write-Ok "Generated strong random CARMEN_REMOTE_RUNTIME_TOKEN."
    }
    $rrUrl = Read-EnvValue "CARMEN_REMOTE_RUNTIME_URL" $EnvFile
    if ([string]::IsNullOrWhiteSpace($rrUrl)) {
      Set-EnvValue "CARMEN_REMOTE_RUNTIME_URL" "http://remote-runner:8787" $EnvFile
      Set-EnvValue "CARMEN_REMOTE_RUNTIME_ALLOW_INTERNAL_HTTP" "1" $EnvFile
    } elseif ($rrUrl -match '^http://remote-runner(:[0-9]+)?$') {
      Set-EnvValue "CARMEN_REMOTE_RUNTIME_ALLOW_INTERNAL_HTTP" "1" $EnvFile
    }
    Set-EnvValue "CARMEN_RUNTIME_ADAPTER" "remote-runner" $EnvFile
  }

  if (-not [string]::IsNullOrWhiteSpace($Domain)) { Set-EnvValue "CARMEN_DOMAIN" $Domain $EnvFile }
  if (-not [string]::IsNullOrWhiteSpace($HttpPort)) {
    if (-not (Test-ValidPort $HttpPort)) { Stop-WithError "Invalid -HttpPort: $HttpPort" }
    Set-EnvValue "CARMEN_HTTP_PORT" $HttpPort $EnvFile
  }
  if (-not [string]::IsNullOrWhiteSpace($HttpsPort)) {
    if (-not (Test-ValidPort $HttpsPort)) { Stop-WithError "Invalid -HttpsPort: $HttpsPort" }
    Set-EnvValue "CARMEN_HTTPS_PORT" $HttpsPort $EnvFile
  }
  if (-not [string]::IsNullOrWhiteSpace($PreviewPort)) {
    if (-not (Test-ValidPort $PreviewPort)) { Stop-WithError "Invalid -PreviewPort: $PreviewPort" }
    Set-EnvValue "PREVIEW_HTTPS_PORT" $PreviewPort $EnvFile
  }

  $effDomain = Read-EnvValue "CARMEN_DOMAIN" $EnvFile
  $effHttp = Read-EnvValue "CARMEN_HTTP_PORT" $EnvFile; if ([string]::IsNullOrWhiteSpace($effHttp)) { $effHttp = "80" }
  $effHttps = Read-EnvValue "CARMEN_HTTPS_PORT" $EnvFile; if ([string]::IsNullOrWhiteSpace($effHttps)) { $effHttps = "443" }
  $effPrev = Read-EnvValue "PREVIEW_HTTPS_PORT" $EnvFile; if ([string]::IsNullOrWhiteSpace($effPrev)) { $effPrev = "8443" }

  if ((Test-PortInUse ([int]$effHttp)) -and -not (Test-PortOwnedByCarmen ([int]$effHttp))) {
    if ($createdFresh -and [string]::IsNullOrWhiteSpace($effDomain) -and [string]::IsNullOrWhiteSpace($HttpPort)) {
      $freeHttp = Find-FreePort @(8080, 8081, 8088, 8090, 3000, 3080)
      if ($freeHttp -eq 0) { Stop-WithError "Port $effHttp and fallback HTTP ports are all in use." "Pass -HttpPort <free-port>." }
      Write-Warn "Port $effHttp is already in use on Windows. Automatically using HTTP port $freeHttp."
      $effHttp = "$freeHttp"
      Set-EnvValue "CARMEN_HTTP_PORT" $effHttp $EnvFile
    } else {
      Stop-WithError "Port $effHttp (CARMEN_HTTP_PORT) is already in use by another process." `
        "Stop the conflicting service (e.g. IIS/Skype) or set CARMEN_HTTP_PORT=<free-port> in $EnvFile."
    }
  }

  if ((Test-PortInUse ([int]$effHttps)) -and -not (Test-PortOwnedByCarmen ([int]$effHttps))) {
    if ($createdFresh -and [string]::IsNullOrWhiteSpace($effDomain) -and [string]::IsNullOrWhiteSpace($HttpsPort)) {
      $freeHttps = Find-FreePort @(8444, 8445, 9443, 10443)
      if ($freeHttps -eq 0) { Stop-WithError "Port $effHttps and fallback HTTPS ports are in use." "Pass -HttpsPort <free-port>." }
      Write-Warn "Port $effHttps is already in use. Automatically using HTTPS port $freeHttps."
      $effHttps = "$freeHttps"
      Set-EnvValue "CARMEN_HTTPS_PORT" $effHttps $EnvFile
    } else {
      Stop-WithError "Port $effHttps (CARMEN_HTTPS_PORT) is already in use." "Set CARMEN_HTTPS_PORT=<free-port> in $EnvFile."
    }
  }

  if ((Test-PortInUse ([int]$effPrev)) -and -not (Test-PortOwnedByCarmen ([int]$effPrev))) {
    if ($createdFresh -and [string]::IsNullOrWhiteSpace($effDomain) -and [string]::IsNullOrWhiteSpace($PreviewPort)) {
      $freePrev = Find-FreePort @(8446, 8447, 8448, 9444)
      if ($freePrev -eq 0) { Stop-WithError "Port $effPrev and fallback preview ports are in use." "Pass -PreviewPort <free-port>." }
      Write-Warn "Port $effPrev is already in use. Automatically using preview port $freePrev."
      $effPrev = "$freePrev"
      Set-EnvValue "PREVIEW_HTTPS_PORT" $effPrev $EnvFile
    } else {
      Stop-WithError "Port $effPrev (PREVIEW_HTTPS_PORT) is already in use." "Set PREVIEW_HTTPS_PORT=<free-port> in $EnvFile."
    }
  }

  $appUrl = Read-EnvValue "APP_URL" $EnvFile
  if ([string]::IsNullOrWhiteSpace($appUrl) -or -not [string]::IsNullOrWhiteSpace($Domain) -or -not [string]::IsNullOrWhiteSpace($HttpPort)) {
    if (-not [string]::IsNullOrWhiteSpace($effDomain) -and $effDomain -ne "localhost") {
      if ($effDomain -match "^https?://") { $appUrl = $effDomain } else { $appUrl = "https://$effDomain" }
    } elseif ($effHttp -eq "80") {
      $appUrl = "http://localhost"
    } else {
      $appUrl = "http://localhost:$effHttp"
    }
    Set-EnvValue "APP_URL" $appUrl $EnvFile
  }
}

function Assert-ValidEnvFile {
  if (-not (Test-Path $EnvFile)) {
    Stop-WithError "Environment file not found: $EnvFile" "Run .\install.ps1 first."
  }
  $errors = 0
  $dbDriver = Read-EnvValue "CARMEN_DB_DRIVER" $EnvFile
  if (-not [string]::IsNullOrWhiteSpace($dbDriver) -and $dbDriver -ne "postgres") {
    Write-Err "CARMEN_DB_DRIVER must be 'postgres'."
    $errors++
  }
  $dbUrl = Read-EnvValue "DATABASE_URL" $EnvFile
  if ([string]::IsNullOrWhiteSpace($dbUrl) -or ($dbUrl -notmatch "^postgres(ql)?://")) {
    Write-Err "DATABASE_URL is missing or not a valid postgresql:// URL."
    $errors++
  }
  $pgPass = Read-EnvValue "POSTGRES_PASSWORD" $EnvFile
  if ($pgPass.Length -lt 12 -or (Test-PlaceholderSecret $pgPass)) {
    Write-Err "POSTGRES_PASSWORD is missing, shorter than 12 characters, or looks like a placeholder."
    $errors++
  }
  $enc = Read-EnvValue "ENCRYPTION_SECRET" $EnvFile
  if ($enc.Length -lt 32 -or (Test-PlaceholderSecret $enc)) {
    Write-Err "ENCRYPTION_SECRET must be at least 32 cryptographically random characters."
    $errors++
  }
  $sess = Read-EnvValue "SESSION_SECRET" $EnvFile
  if ($sess.Length -lt 32 -or (Test-PlaceholderSecret $sess)) {
    Write-Err "SESSION_SECRET must be at least 32 cryptographically random characters."
    $errors++
  }

  foreach ($pair in @(
    @("CARMEN_HTTP_PORT", (Read-EnvValue "CARMEN_HTTP_PORT" $EnvFile)),
    @("CARMEN_HTTPS_PORT", (Read-EnvValue "CARMEN_HTTPS_PORT" $EnvFile)),
    @("PREVIEW_HTTPS_PORT", (Read-EnvValue "PREVIEW_HTTPS_PORT" $EnvFile))
  )) {
    $val = $pair[1]
    if (-not [string]::IsNullOrWhiteSpace($val) -and -not (Test-ValidPort $val)) {
      Write-Err "$($pair[0]) has an invalid port number."
      $errors++
    }
  }

  if ($errors -gt 0) {
    Stop-WithError "Environment validation failed with $errors error(s) in $EnvFile." `
      "Fix the reported keys in $EnvFile and re-run .\install.ps1."
  }
  Write-Ok "Environment validation passed ($EnvFile)."
}

# ── Health & Migration Helpers ────────────────────────────────────────────────
function Wait-ServiceHealthy([string]$Service, [int]$TimeoutSec = 120) {
  $elapsed = 0
  while ($elapsed -lt $TimeoutSec) {
    $cid = ((Invoke-ComposeCapture @("ps", "-q", $Service)) -split "`n" | Select-Object -First 1).Trim()
    if (-not [string]::IsNullOrWhiteSpace($cid)) {
      $res = Invoke-NativeCapture "docker" @("inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", $cid)
      $status = $res.Output.Trim()
      if ($status -eq "healthy") {
        Write-Ok "Service '$Service' is healthy."
        return $true
      }
      if ($status -eq "exited" -or $status -eq "dead") {
        Write-Err "Service '$Service' exited unexpectedly."
        try { Invoke-Compose @("logs", "--tail", "40", $Service) } catch {}
        return $false
      }
    }
    Start-Sleep -Seconds 2
    $elapsed += 2
  }
  Write-Err "Timed out waiting for service '$Service' after ${TimeoutSec}s."
  try { Invoke-Compose @("logs", "--tail", "40", $Service) } catch {}
  return $false
}

function Assert-HttpHealth {
  try {
    Invoke-Compose @("exec", "-T", "app", "node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))")
  } catch {
    Stop-WithError "CARMEN app /api/health check failed inside container." "Inspect logs with '.\carmen.ps1 logs app'."
  }
  Write-Ok "Application /api/health endpoint verified inside container."

  $effDomain = Read-EnvValue "CARMEN_DOMAIN" $EnvFile
  $effHttp = Read-EnvValue "CARMEN_HTTP_PORT" $EnvFile
  if ([string]::IsNullOrWhiteSpace($effHttp)) { $effHttp = "80" }
  if ([string]::IsNullOrWhiteSpace($effDomain)) {
    $url = "http://127.0.0.1:$effHttp/api/health"
    for ($i = 0; $i -lt 15; $i++) {
      try {
        $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop
        if ($resp.StatusCode -eq 200) {
          Write-Ok "Reverse proxy HTTP health check passed ($url)."
          return
        }
      } catch {
        Start-Sleep -Seconds 1
      }
    }
    Write-Warn "Direct container health passed, but proxy probe $url did not respond within 15s. Check '.\carmen.ps1 logs caddy'."
  }
}

function Get-AccessUrl {
  $appUrl = Read-EnvValue "APP_URL" $EnvFile
  if (-not [string]::IsNullOrWhiteSpace($appUrl)) { return $appUrl }
  $effDomain = Read-EnvValue "CARMEN_DOMAIN" $EnvFile
  $effHttp = Read-EnvValue "CARMEN_HTTP_PORT" $EnvFile
  if ([string]::IsNullOrWhiteSpace($effHttp)) { $effHttp = "80" }
  if (-not [string]::IsNullOrWhiteSpace($effDomain) -and $effDomain -ne "localhost") { return "https://$effDomain" }
  if ($effHttp -eq "80") { return "http://localhost" }
  return "http://localhost:$effHttp"
}

function Invoke-DbMigrations {
  Write-Info "Applying idempotent PostgreSQL schema and migrations..."
  Invoke-Compose @("run", "--rm", "--no-deps", "app", "./node_modules/.bin/tsx", "server/db/runMigrations.ts")
  Write-Ok "PostgreSQL schema and migrations verified."
}

function Test-PgBouncerEnabled {
  $v = Read-EnvValue "PGBOUNCER_ENABLED" $EnvFile
  return ($WithPgBouncer -or $v -eq "1" -or $v -eq "true")
}

function Test-RemoteRunnerEnabled {
  $v = Read-EnvValue "CARMEN_RUNTIME_ADAPTER" $EnvFile
  return ($WithRemoteRunner -or $v -eq "remote-runner")
}

function Invoke-BuildAppImages {
  if (Test-RemoteRunnerEnabled) {
    Invoke-Compose @("build", "app", "remote-runner")
  } else {
    Invoke-Compose @("build", "app")
  }
}

function Wait-OptionalProfiles {
  if ($WithRedis -or ((Read-EnvValue "REDIS_URL" $EnvFile) -match "://redis:")) {
    if (-not (Wait-ServiceHealthy "redis" 60)) { Write-Warn "Redis health check did not pass within 60s." }
  }
  if (Test-PgBouncerEnabled) {
    if (-not (Wait-ServiceHealthy "pgbouncer" 60)) { Stop-WithError "PgBouncer service failed to become healthy." "Check '.\carmen.ps1 logs pgbouncer'." }
  }
  if (Test-RemoteRunnerEnabled) {
    if (-not (Wait-ServiceHealthy "remote-runner" 90)) { Stop-WithError "RemoteRunner service failed to become healthy." "Check '.\carmen.ps1 logs remote-runner'." }
  }
}

# ── Commands ──────────────────────────────────────────────────────────────────
function Invoke-Install {
  Write-Step "1/6 Checking prerequisites (Docker Desktop, Compose, RAM, disk, network)"
  Test-DockerPrereqs
  Test-SystemResources
  Test-NetworkConnectivity

  Write-Step "2/6 Preparing and validating secure environment configuration"
  Initialize-EnvFile
  Assert-ValidEnvFile

  Write-Step "3/6 Pulling infrastructure images and building CARMEN"
  try {
    Invoke-Compose @("pull", "--ignore-buildable")
  } catch {
    Write-Warn "Image pull returned a warning; continuing with available local images."
  }
  if (-not $NoBuild) {
    Invoke-BuildAppImages
    Write-Ok "CARMEN application Docker image built successfully."
  } else {
    Write-Warn "Skipping image build (-NoBuild)."
  }

  Write-Step "4/6 Starting PostgreSQL and waiting for readiness"
  Invoke-Compose @("up", "-d", "postgres")
  if (-not (Wait-ServiceHealthy "postgres" 90)) {
    Stop-WithError "PostgreSQL did not become ready." "Check '.\carmen.ps1 logs postgres'."
  }
  if (Test-PgBouncerEnabled) {
    Invoke-Compose @("up", "-d", "pgbouncer")
    if (-not (Wait-ServiceHealthy "pgbouncer" 60)) { Stop-WithError "PgBouncer did not become ready." "Check '.\carmen.ps1 logs pgbouncer'." }
  }

  Write-Step "5/6 Running idempotent database bootstrap and migrations"
  Invoke-DbMigrations

  Write-Step "6/6 Starting all CARMEN services and verifying health"
  Invoke-Compose @("up", "-d")
  if (-not (Wait-ServiceHealthy "app" 120)) { Stop-WithError "CARMEN application failed to start." "Check '.\carmen.ps1 logs app'." }
  if (-not (Wait-ServiceHealthy "caddy" 60)) { Stop-WithError "Caddy reverse proxy failed to start." "Check '.\carmen.ps1 logs caddy'." }
  Wait-OptionalProfiles
  Assert-HttpHealth

  $url = Get-AccessUrl
  Write-Host "`n======================================================================" -ForegroundColor Green
  Write-Host "  CARMEN installation complete!" -ForegroundColor Green
  Write-Host "======================================================================" -ForegroundColor Green
  Write-Host "  Access URL : $url" -ForegroundColor White
  Write-Host "  Env File   : $EnvFile (owner-only ACL; secrets are never printed)"
  Write-Host ""
  Write-Host "  Useful commands:"
  Write-Host "    .\carmen.ps1 status     Check service health & URLs"
  Write-Host "    .\carmen.ps1 logs -Follow   Follow live logs"
  Write-Host "    .\carmen.ps1 backup     Create a verified backup"
  Write-Host "    .\carmen.ps1 update     Safely back up, rebuild, migrate & restart"
  Write-Host "    .\carmen.ps1 stop       Stop CARMEN safely"
  Write-Host "======================================================================`n" -ForegroundColor Green
}

function Invoke-Start {
  Test-DockerPrereqs
  Assert-ValidEnvFile
  Write-Step "Starting CARMEN services"
  Invoke-Compose @("up", "-d")
  if (-not (Wait-ServiceHealthy "postgres" 90)) { Stop-WithError "PostgreSQL failed to start." }
  if (-not (Wait-ServiceHealthy "app" 120)) { Stop-WithError "CARMEN app failed to start." }
  if (-not (Wait-ServiceHealthy "caddy" 60)) { Stop-WithError "Caddy failed to start." }
  Wait-OptionalProfiles
  Assert-HttpHealth
  Write-Ok "CARMEN is running at $(Get-AccessUrl)"
}

function Invoke-Stop {
  Test-DockerPrereqs
  Write-Step "Stopping CARMEN services gracefully"
  Invoke-Compose @("stop")
  Write-Ok "All CARMEN services stopped safely (persistent volumes preserved)."
}

function Invoke-Restart {
  Test-DockerPrereqs
  Assert-ValidEnvFile
  Write-Step "Restarting CARMEN services gracefully"
  Invoke-Compose @("stop")
  Invoke-Compose @("up", "-d")
  if (-not (Wait-ServiceHealthy "postgres" 90)) { Stop-WithError "PostgreSQL failed to restart." }
  if (-not (Wait-ServiceHealthy "app" 120)) { Stop-WithError "CARMEN app failed to restart." }
  if (-not (Wait-ServiceHealthy "caddy" 60)) { Stop-WithError "Caddy failed to restart." }
  Wait-OptionalProfiles
  Assert-HttpHealth
  Write-Ok "CARMEN restarted and healthy at $(Get-AccessUrl)"
}

function Invoke-Status {
  Test-DockerPrereqs
  Write-Step "CARMEN Service Status"
  Invoke-Compose @("ps")
  Write-Host ""
  if (Test-Path $EnvFile) {
    Write-Info "Access URL : $(Get-AccessUrl)"
    Write-Info "Env File   : $EnvFile"
    $healthOut = Invoke-ComposeCapture @("exec", "-T", "app", "node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>r.text()).then(t=>console.log(t)).catch(()=>process.exit(1))")
    if (-not [string]::IsNullOrWhiteSpace($healthOut)) {
      Write-Ok "Live /api/health: $($healthOut.Trim())"
    } else {
      Write-Warn "Could not reach live /api/health (app container may be stopped)."
    }
  } else {
    Write-Warn "No .env file found at $EnvFile. Run .\install.ps1 to install CARMEN."
  }
}

function Invoke-Logs {
  Test-DockerPrereqs
  $logArgs = New-Object System.Collections.Generic.List[string]
  $logArgs.Add("logs")
  $logArgs.Add("--tail")
  $logArgs.Add("$Tail")
  if ($Follow) { $logArgs.Add("-f") }
  if (-not [string]::IsNullOrWhiteSpace($Target)) { $logArgs.Add($Target) }
  Invoke-Compose $logArgs.ToArray()
}

function Invoke-Backup([string]$OverrideLabel = "") {
  Test-DockerPrereqs
  Assert-ValidEnvFile

  $rootDir = if (-not [string]::IsNullOrWhiteSpace($BackupDir)) { $BackupDir } else { Join-Path $ScriptDir "backups" }
  $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss")
  $effLabel = if (-not [string]::IsNullOrWhiteSpace($OverrideLabel)) { $OverrideLabel } else { $Label }
  $suffix = ""
  if (-not [string]::IsNullOrWhiteSpace($effLabel)) {
    $cleanLabel = ($effLabel -replace "[^a-zA-Z0-9._-]", "")
    if ($cleanLabel) { $suffix = "-$cleanLabel" }
  }
  $outDir = Join-Path $rootDir "carmen-backup-${stamp}${suffix}"
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  Set-RestrictiveAcl $outDir

  Write-Step "Creating verified CARMEN backup in $outDir"
  Invoke-Compose @("up", "-d", "postgres")
  if (-not (Wait-ServiceHealthy "postgres" 60)) { Stop-WithError "PostgreSQL must be healthy to create a backup." }

  $pgUser = Read-EnvValue "POSTGRES_USER" $EnvFile; if ([string]::IsNullOrWhiteSpace($pgUser)) { $pgUser = "carmen" }
  $pgDb = Read-EnvValue "POSTGRES_DB" $EnvFile; if ([string]::IsNullOrWhiteSpace($pgDb)) { $pgDb = "carmen" }
  $pgCid = ((Invoke-ComposeCapture @("ps", "-q", "postgres")) -split "`n" | Select-Object -First 1).Trim()
  if ([string]::IsNullOrWhiteSpace($pgCid)) { Stop-WithError "Could not locate running postgres container." }

  $dumpFile = Join-Path $outDir "postgres.dump"
  Write-Info "Dumping PostgreSQL database '$pgDb' (binary-safe custom format)..."
  # Write dump inside container and copy out via docker cp to avoid PowerShell 5.1 binary stdout corruption
  Invoke-Compose @("exec", "-T", "postgres", "pg_dump", "-U", $pgUser, "-d", $pgDb, "--format=custom", "--no-owner", "--no-privileges", "-f", "/tmp/carmen_backup.dump")
  try {
    Invoke-Compose @("exec", "-T", "postgres", "pg_restore", "--list", "/tmp/carmen_backup.dump") | Out-Null
    if ((Invoke-NativeQuiet "docker" @("cp", "${pgCid}:/tmp/carmen_backup.dump", $dumpFile)) -ne 0) {
      Stop-WithError "docker cp failed while copying postgres.dump."
    }
  } finally {
    [void](Invoke-NativeQuiet "docker" @("exec", $pgCid, "rm", "-f", "/tmp/carmen_backup.dump"))
  }
  Set-RestrictiveAcl $dumpFile
  Write-Ok "PostgreSQL dump created and verified."

  $dataVol = Get-VolumeName "carmen_data"
  $dataArchive = Join-Path $outDir "carmen_data.tar.gz"
  if ((Invoke-NativeQuiet "docker" @("volume", "inspect", $dataVol)) -eq 0) {
    Write-Info "Archiving persistent data volume '$dataVol'..."
    if ((Invoke-NativeQuiet "docker" @("run", "--rm", "--entrypoint", "sh", "-v", "${dataVol}:/data:ro", "-v", "${outDir}:/backup", "postgres:16-alpine", "-c", "tar -czf /backup/carmen_data.tar.gz -C /data .")) -ne 0) {
      Stop-WithError "Failed to archive carmen_data volume."
    }
    Set-RestrictiveAcl $dataArchive
    Write-Ok "Data volume archive created."
  } else {
    Write-Warn "Docker volume '$dataVol' does not exist yet; creating empty archive."
    [void](Invoke-NativeQuiet "docker" @("run", "--rm", "--entrypoint", "sh", "-v", "${outDir}:/backup", "postgres:16-alpine", "-c", "mkdir -p /tmp/empty && tar -czf /backup/carmen_data.tar.gz -C /tmp/empty ."))
  }

  $pgHash = (Get-FileHash -Path $dumpFile -Algorithm SHA256).Hash.ToLowerInvariant()
  $dataHash = (Get-FileHash -Path $dataArchive -Algorithm SHA256).Hash.ToLowerInvariant()
  $sumText = "${pgHash}  postgres.dump`n${dataHash}  carmen_data.tar.gz`n"
  $sumFile = Join-Path $outDir "SHA256SUMS"
  [System.IO.File]::WriteAllText($sumFile, $sumText, $Utf8NoBom)
  Set-RestrictiveAcl $sumFile

  $gitSha = "unknown"
  if (Get-Command git -ErrorAction SilentlyContinue) {
    $shaRes = Invoke-NativeCapture "git" @("rev-parse", "--short", "HEAD")
    if ($shaRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($shaRes.Output)) { $gitSha = $shaRes.Output.Trim() }
  }
  $manifest = @{
    createdAt         = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    projectName       = (Get-ComposeProjectName)
    gitCommit         = $gitSha
    postgresDb        = $pgDb
    postgresUser      = $pgUser
    postgresDumpBytes = (Get-Item $dumpFile).Length
    dataArchiveBytes  = (Get-Item $dataArchive).Length
  } | ConvertTo-Json
  $manifestFile = Join-Path $outDir "manifest.json"
  [System.IO.File]::WriteAllText($manifestFile, $manifest + "`n", $Utf8NoBom)
  Set-RestrictiveAcl $manifestFile

  Write-Ok "Backup complete and verified: $outDir"
  Write-Info "Keep a separate secure copy of $EnvFile (required to decrypt stored BYOK secrets)."
}

function Invoke-Restore {
  Test-DockerPrereqs
  Assert-ValidEnvFile

  if ([string]::IsNullOrWhiteSpace($Target)) {
    Stop-WithError "Missing backup directory argument." "Usage: .\carmen.ps1 restore <backup_dir> -ConfirmAction"
  }
  $srcDir = if ([System.IO.Path]::IsPathRooted($Target)) { $Target } else { Join-Path $OrigPwd $Target }
  if (-not (Test-Path $srcDir -PathType Container)) { Stop-WithError "Backup directory does not exist: $srcDir" }

  $dumpFile = Join-Path $srcDir "postgres.dump"
  $dataArchive = Join-Path $srcDir "carmen_data.tar.gz"
  if (-not (Test-Path $dumpFile)) { Stop-WithError "Missing postgres.dump inside $srcDir" }
  if (-not (Test-Path $dataArchive)) { Stop-WithError "Missing carmen_data.tar.gz inside $srcDir" }

  if (-not $ConfirmAction) {
    Stop-WithError "Restore replaces the current PostgreSQL database and carmen_data volume. Pass -ConfirmAction to proceed." `
      "Run: .\carmen.ps1 restore `"$srcDir`" -ConfirmAction"
  }

  Write-Step "1/5 Verifying backup integrity before modifying live data"
  $sumFile = Join-Path $srcDir "SHA256SUMS"
  if (Test-Path $sumFile) {
    foreach ($line in [System.IO.File]::ReadAllLines($sumFile, $Utf8NoBom)) {
      if ($line -match "^([0-9a-fA-F]{64})\s+\*?(.+)$") {
        $expected = $Matches[1].ToLowerInvariant()
        $relFile = $Matches[2].Trim()
        $fullPath = Join-Path $srcDir $relFile
        if (-not (Test-Path $fullPath)) { Stop-WithError "Checksum file references missing file: $relFile" }
        $actual = (Get-FileHash -Path $fullPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) {
          Stop-WithError "SHA-256 mismatch for $relFile. Aborting restore before touching live data."
        }
      }
    }
    Write-Ok "SHA-256 checksums verified."
  } else {
    Write-Warn "No SHA256SUMS file found; verifying archive structures directly."
  }

  Invoke-Compose @("up", "-d", "postgres")
  if (-not (Wait-ServiceHealthy "postgres" 60)) { Stop-WithError "PostgreSQL must be healthy before restoring." }
  $pgCid = ((Invoke-ComposeCapture @("ps", "-q", "postgres")) -split "`n" | Select-Object -First 1).Trim()

  if ((Invoke-NativeQuiet "docker" @("cp", $dumpFile, "${pgCid}:/tmp/carmen_restore.dump")) -ne 0) {
    Stop-WithError "Failed to stage postgres.dump into postgres container."
  }
  try {
    if ((Invoke-NativeQuiet "docker" @("exec", $pgCid, "pg_restore", "--list", "/tmp/carmen_restore.dump")) -ne 0) {
      Stop-WithError "postgres.dump failed pg_restore --list validation. Aborting restore."
    }
    if ((Invoke-NativeQuiet "docker" @("run", "--rm", "--entrypoint", "sh", "-v", "${srcDir}:/backup:ro", "postgres:16-alpine", "-c", "tar -tzf /backup/carmen_data.tar.gz >/dev/null")) -ne 0) {
      Stop-WithError "carmen_data.tar.gz is not a valid gzip tar archive. Aborting restore."
    }
    Write-Ok "Backup archives verified."

    Write-Step "2/5 Stopping application writers cleanly"
    try { Invoke-Compose @("stop", "app", "caddy", "remote-runner", "pgbouncer") } catch {
      try { Invoke-Compose @("stop", "app", "caddy") } catch {}
    }

    Write-Step "3/5 Restoring PostgreSQL database"
    $pgUser = Read-EnvValue "POSTGRES_USER" $EnvFile; if ([string]::IsNullOrWhiteSpace($pgUser)) { $pgUser = "carmen" }
    $pgDb = Read-EnvValue "POSTGRES_DB" $EnvFile; if ([string]::IsNullOrWhiteSpace($pgDb)) { $pgDb = "carmen" }
    if ($pgDb -notmatch "^[a-zA-Z0-9_]+$") { Stop-WithError "Unsafe POSTGRES_DB identifier: $pgDb" }
    if ($pgUser -notmatch "^[a-zA-Z0-9_]+$") { Stop-WithError "Unsafe POSTGRES_USER identifier: $pgUser" }

    [void](Invoke-NativeQuiet "docker" @("exec", $pgCid, "psql", "-U", $pgUser, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$pgDb' AND pid <> pg_backend_pid();"))
    Invoke-Compose @("exec", "-T", "postgres", "psql", "-U", $pgUser, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "DROP DATABASE IF EXISTS $pgDb;", "-c", "CREATE DATABASE $pgDb OWNER $pgUser;")
    Invoke-Compose @("exec", "-T", "postgres", "pg_restore", "-U", $pgUser, "-d", $pgDb, "--no-owner", "--no-privileges", "--exit-on-error", "/tmp/carmen_restore.dump")
    Write-Ok "PostgreSQL database restored."
  } finally {
    [void](Invoke-NativeQuiet "docker" @("exec", $pgCid, "rm", "-f", "/tmp/carmen_restore.dump"))
  }

  Write-Step "4/5 Restoring persistent carmen_data volume"
  $dataVol = Get-VolumeName "carmen_data"
  [void](Invoke-NativeQuiet "docker" @("volume", "create", $dataVol))
  if ((Invoke-NativeQuiet "docker" @("run", "--rm", "--entrypoint", "sh", "-v", "${dataVol}:/data", "-v", "${srcDir}:/backup:ro", "postgres:16-alpine", "-c", "find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf /backup/carmen_data.tar.gz -C /data")) -ne 0) {
    Stop-WithError "Failed to restore carmen_data volume."
  }
  Write-Ok "Persistent data volume restored."

  Write-Step "5/5 Running migrations and restarting CARMEN"
  Invoke-DbMigrations
  Invoke-Compose @("up", "-d")
  if (-not (Wait-ServiceHealthy "app" 120)) { Stop-WithError "CARMEN app failed to start after restore." }
  if (-not (Wait-ServiceHealthy "caddy" 60)) { Stop-WithError "Caddy failed to start after restore." }
  Wait-OptionalProfiles
  Assert-HttpHealth
  Write-Ok "Restore completed and verified at $(Get-AccessUrl)"
}

function Invoke-Update {
  Test-DockerPrereqs
  Assert-ValidEnvFile

  Write-Step "1/6 Creating automatic pre-update safety backup"
  Invoke-Backup "pre-update"

  Write-Step "2/6 Checking repository updates"
  if ($SkipPull) {
    Write-Info "Skipping 'git pull' (-SkipPull); rebuilding from current working tree."
  } elseif (Get-Command git -ErrorAction SilentlyContinue) {
    if ((Invoke-NativeQuiet "git" @("rev-parse", "--is-inside-work-tree")) -eq 0) {
      $dirtyRes = Invoke-NativeCapture "git" @("status", "--porcelain")
      if (-not [string]::IsNullOrWhiteSpace($dirtyRes.Output)) {
        Write-Warn "Local uncommitted changes detected; skipping 'git pull' to preserve local edits."
      } else {
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
          & git pull --ff-only
          $pullCode = $LASTEXITCODE
        } finally {
          $ErrorActionPreference = $prevPref
        }
        if ($pullCode -ne 0) {
          Stop-WithError "git pull --ff-only failed." "Resolve git branch state or run '.\carmen.ps1 update -SkipPull'."
        }
        Write-Ok "Repository updated via fast-forward pull."
      }
    }
  } else {
    Write-Info "git is not installed; rebuilding from local files."
  }

  Write-Step "3/6 Preserving configuration and rebuilding application image"
  Initialize-EnvFile
  Assert-ValidEnvFile
  if (-not $NoBuild) {
    Invoke-BuildAppImages
    Write-Ok "Updated CARMEN image built."
  } else {
    Write-Warn "Skipping image build (-NoBuild)."
  }

  Write-Step "4/6 Ensuring PostgreSQL is ready and applying migrations"
  Invoke-Compose @("up", "-d", "postgres")
  if (-not (Wait-ServiceHealthy "postgres" 90)) { Stop-WithError "PostgreSQL is not healthy." }
  if (Test-PgBouncerEnabled) {
    Invoke-Compose @("up", "-d", "pgbouncer")
    if (-not (Wait-ServiceHealthy "pgbouncer" 60)) { Stop-WithError "PgBouncer is not healthy." }
  }
  Invoke-DbMigrations

  Write-Step "5/6 Restarting services with updated image"
  Invoke-Compose @("up", "-d", "--remove-orphans")
  if (-not (Wait-ServiceHealthy "app" 120)) { Stop-WithError "Updated CARMEN app failed to start." "Inspect logs with '.\carmen.ps1 logs app' or restore from the pre-update backup." }
  if (-not (Wait-ServiceHealthy "caddy" 60)) { Stop-WithError "Caddy failed to start after update." }
  Wait-OptionalProfiles

  Write-Step "6/6 Verifying post-update health"
  Assert-HttpHealth
  Write-Ok "CARMEN update completed safely! Access URL: $(Get-AccessUrl)"
}

function Invoke-Uninstall {
  Test-DockerPrereqs
  if ($PurgeData) {
    if (-not $ConfirmPurgeData) {
      Write-Warn "WARNING: -PurgeData will PERMANENTLY DELETE all PostgreSQL databases, projects, sandboxes, and TLS state!"
      $reply = Read-Host "Type DELETE to confirm permanent volume deletion"
      if ($reply -ne "DELETE") {
        Stop-WithError "Uninstall aborted. User data and volumes were NOT deleted."
      }
    }
    Write-Step "Removing CARMEN containers, networks, AND persistent volumes"
    Invoke-Compose @("down", "--volumes", "--remove-orphans")
    Write-Ok "CARMEN containers, networks, and persistent volumes removed. Your $EnvFile and backups\ were left untouched."
  } else {
    Write-Step "Removing CARMEN containers and networks (PROTECTING all persistent data volumes)"
    Invoke-Compose @("down", "--remove-orphans")
    Write-Ok "CARMEN containers stopped and removed."
    Write-Info "Protected and kept intact:"
    Write-Info "  - PostgreSQL & application Docker volumes (postgres_data, carmen_data, redis_data, caddy_data)"
    Write-Info "  - Environment configuration ($EnvFile)"
    Write-Info "  - Backups directory ($(Join-Path $ScriptDir 'backups'))"
    Write-Info "To also permanently delete Docker volumes, re-run with: .\carmen.ps1 uninstall -PurgeData"
  }
}

# ── Dispatch ──────────────────────────────────────────────────────────────────
switch ($Command.ToLowerInvariant()) {
  "install"   { Invoke-Install }
  "start"     { Invoke-Start }
  "stop"      { Invoke-Stop }
  "restart"   { Invoke-Restart }
  "update"    { Invoke-Update }
  "status"    { Invoke-Status }
  "logs"      { Invoke-Logs }
  "backup"    { Invoke-Backup }
  "restore"   { Invoke-Restore }
  "uninstall" { Invoke-Uninstall }
  "help"      { Show-Help }
  "-h"        { Show-Help }
  "--help"    { Show-Help }
  default     {
    Write-Err "Unknown command: $Command"
    Show-Help
    exit 1
  }
}
