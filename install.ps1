# Installs ashe-agent (and aa) on Windows x64 after verifying SHA-256 against SHA256SUMS.txt.
[CmdletBinding()]
param(
  [string]$Version = "",
  [string]$BaseUrl = "",
  [string]$InstallDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoUrl = "https://github.com/AsheTheWings/ashe-agent"
$ArchiveName = "ashe-agent-windows-x64.zip"

$arch = ""
try {
  $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToUpperInvariant()
} catch {
  $arch = ($env:PROCESSOR_ARCHITECTURE + "").ToUpperInvariant()
}
if ($arch -ne "X64" -and $arch -ne "AMD64") {
  throw "Unsupported Windows architecture '$arch'. Only x64 (AMD64) is supported."
}

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw "LOCALAPPDATA is not set; pass -InstallDir explicitly."
  }
  $InstallDir = Join-Path $env:LOCALAPPDATA "ashe-agent\bin"
}

if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
  if (-not [string]::IsNullOrWhiteSpace($Version)) {
    $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
    if ($tag -notmatch '^[A-Za-z0-9._+-]+$') {
      throw "Invalid version tag: $tag"
    }
    $BaseUrl = "$RepoUrl/releases/download/$tag"
  } else {
    $BaseUrl = "$RepoUrl/releases/latest/download"
  }
} else {
  $BaseUrl = $BaseUrl.TrimEnd("/")
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore on runtimes where TLS 1.2+ is already managed by the OS.
}

$workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ashe-agent-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
  $sumsPath = Join-Path $workDir "SHA256SUMS.txt"
  $archivePath = Join-Path $workDir $ArchiveName

  Write-Host "Downloading $ArchiveName..."
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $sumsPath
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$ArchiveName" -OutFile $archivePath

  $expectedSha = $null
  foreach ($line in Get-Content -Path $sumsPath -Encoding UTF8) {
    if ($line -match '^\s*([0-9A-Fa-f]{64})\s+\*?(.+?)\s*$') {
      if ($Matches[2] -eq $ArchiveName) {
        $expectedSha = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if ($null -eq $expectedSha) {
    throw "SHA256SUMS.txt does not contain a valid SHA-256 entry for $ArchiveName"
  }

  $actualSha = (Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha) {
    throw "SHA-256 mismatch for ${ArchiveName}: expected $expectedSha, got $actualSha"
  }

  $extractDir = Join-Path $workDir "extract"
  Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDir -Force

  $harnessSrc = Join-Path $extractDir "bin\ashe-agent.exe"
  if (-not (Test-Path -LiteralPath $harnessSrc -PathType Leaf)) {
    throw "Archive $ArchiveName is missing bin\ashe-agent.exe"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  Copy-Item -LiteralPath $harnessSrc -Destination (Join-Path $InstallDir "ashe-agent.exe") -Force

  $cliSrc = Join-Path $extractDir "bin\aa.exe"
  if (Test-Path -LiteralPath $cliSrc -PathType Leaf) {
    Copy-Item -LiteralPath $cliSrc -Destination (Join-Path $InstallDir "aa.exe") -Force
  }

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $segments = @()
  if (-not [string]::IsNullOrWhiteSpace($userPath)) {
    $segments = $userPath.Split(";") | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
  }
  $normalizedInstall = $InstallDir.TrimEnd("\")
  $alreadyPresent = $false
  foreach ($seg in $segments) {
    if ($seg.TrimEnd("\").Equals($normalizedInstall, [System.StringComparison]::OrdinalIgnoreCase)) {
      $alreadyPresent = $true
      break
    }
  }
  if (-not $alreadyPresent) {
    $updatedPath = if ($segments.Count -eq 0) { $InstallDir } else { ($segments + $InstallDir) -join ";" }
    [Environment]::SetEnvironmentVariable("Path", $updatedPath, "User")
    $env:Path = "$InstallDir;$env:Path"
    Write-Host "Added $InstallDir to your user PATH."
  }

  Write-Host "Installed ashe-agent to $(Join-Path $InstallDir 'ashe-agent.exe')"
  Write-Host ""
  Write-Host "Next steps:"
  Write-Host "  ashe-agent up"
  Write-Host "  ashe-agent connect <hub-url>"
} finally {
  if (Test-Path -LiteralPath $workDir) {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
