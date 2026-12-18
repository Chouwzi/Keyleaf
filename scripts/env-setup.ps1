# Keyleaf optional Windows workstation helper:
# Relocates build/SDK/package caches off C: when target drives (or KEYLEAF_CACHE_ROOT) exist,
# selects a non-GraalVM HotSpot JDK >= 21 (never LibericaNIK), and auto-detects ANDROID_HOME & OPUS_SOURCE_DIR.

function Test-ValidHotSpotJdk {
    param([string]$JdkDir)
    if ([string]::IsNullOrWhiteSpace($JdkDir)) { return $false }
    if ($JdkDir -match 'LibericaNIK|GraalVM') { return $false }
    $javaExe = Join-Path $JdkDir "bin\java.exe"
    if (-not (Test-Path $javaExe)) { return $false }
    try {
        $verLines = (& $javaExe -version 2>&1) -join "`n"
        if ($verLines -match 'GraalVM|LibericaNIK') { return $false }
        if ($verLines -match 'version "(\d+)') {
            $major = [int]$Matches[1]
            return ($major -ge 21)
        }
    } catch {
        return $false
    }
    return $false
}

# 1. Drive-guarded cache relocation (safe on C:-only machines)
$cacheRoot = $null
if (-not [string]::IsNullOrWhiteSpace($env:KEYLEAF_CACHE_ROOT)) {
    $cacheRoot = $env:KEYLEAF_CACHE_ROOT
} elseif (Test-Path "D:\") {
    $cacheRoot = "D:\Caches"
}

if ($cacheRoot) {
    $cacheDirs = @(
        (Join-Path $cacheRoot "gradle"),
        (Join-Path $cacheRoot "android"),
        (Join-Path $cacheRoot "bun"),
        (Join-Path $cacheRoot "npm-cache"),
        (Join-Path $cacheRoot "ms-playwright"),
        (Join-Path $cacheRoot "wt"),
        (Join-Path $cacheRoot "refs")
    )
    foreach ($d in $cacheDirs) {
        if (-not (Test-Path $d)) {
            New-Item -ItemType Directory -Path $d -Force | Out-Null
        }
    }
    $env:GRADLE_USER_HOME         = Join-Path $cacheRoot "gradle"
    $env:ANDROID_USER_HOME        = Join-Path $cacheRoot "android"
    $env:BUN_INSTALL_CACHE_DIR    = Join-Path $cacheRoot "bun"
    $env:NPM_CONFIG_CACHE         = Join-Path $cacheRoot "npm-cache"
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cacheRoot "ms-playwright"
} else {
    Write-Host "[env-setup] No D:\ drive or KEYLEAF_CACHE_ROOT set; keeping default OS cache directories."
}

$tempRoot = $null
if (-not [string]::IsNullOrWhiteSpace($env:KEYLEAF_TEMP_DIR)) {
    $tempRoot = $env:KEYLEAF_TEMP_DIR
} elseif (Test-Path "E:\") {
    $tempRoot = "E:\AI_Hub\temp"
}
if ($tempRoot) {
    if (-not (Test-Path $tempRoot)) {
        New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
    }
    $env:TEMP = $tempRoot
    $env:TMP  = $tempRoot
}

# 2. Auto-detect ANDROID_HOME / ANDROID_SDK_ROOT
$androidCandidates = @(
    $env:ANDROID_HOME,
    $env:ANDROID_SDK_ROOT,
    "D:\Dev\Android\Sdk",
    (Join-Path $env:LOCALAPPDATA "Android\Sdk")
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

foreach ($sdk in $androidCandidates) {
    if (Test-Path $sdk) {
        $env:ANDROID_HOME     = $sdk
        $env:ANDROID_SDK_ROOT = $sdk
        break
    }
}

# 3. Prefer non-GraalVM HotSpot JDK >= 21: existing valid -> Temurin 21 -> Temurin 23 -> other HotSpot >= 21 -> warn
# NEVER fall back to LibericaNIK / GraalVM (breaks AGP JdkImageTransform jlink jdk.internal.vm.ci).
$selectedJdk = $null
if (Test-ValidHotSpotJdk $env:JAVA_HOME) {
    $selectedJdk = $env:JAVA_HOME
} else {
    $jdkProbeGlobs = @(
        (Join-Path $env:USERPROFILE ".jdks\temurin-21*"),
        "C:\Program Files\Eclipse Adoptium\jdk-21*",
        "C:\Program Files\Microsoft\jdk-21*",
        "C:\Program Files\Java\jdk-21*",
        (Join-Path $env:USERPROFILE ".jdks\temurin-23*"),
        "C:\Program Files\Eclipse Adoptium\jdk-23*",
        "C:\Program Files\Java\jdk-23*",
        (Join-Path $env:USERPROFILE ".jdks\temurin-*"),
        "C:\Program Files\Eclipse Adoptium\jdk-*",
        (Join-Path $env:USERPROFILE ".jdks\openjdk-*")
    )
    foreach ($glob in $jdkProbeGlobs) {
        $matches = Get-Item -Path $glob -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($item in $matches) {
            if ($item.PSIsContainer -and (Test-ValidHotSpotJdk $item.FullName)) {
                $selectedJdk = $item.FullName
                break
            }
        }
        if ($selectedJdk) { break }
    }
}

if ($selectedJdk) {
    $env:JAVA_HOME = $selectedJdk
} else {
    if ($env:JAVA_HOME -match 'LibericaNIK|GraalVM') {
        Remove-Item Env:JAVA_HOME -ErrorAction SilentlyContinue
    }
    Write-Warning "[env-setup] No non-GraalVM HotSpot JDK >= 21 found (LibericaNIK/GraalVM is intentionally skipped because it breaks AGP JdkImageTransform). Install Eclipse Temurin JDK 21 or 23."
}

# 4. Auto-detect OPUS_SOURCE_DIR
$repoOpusVendor = if ($PSScriptRoot) {
    Join-Path $PSScriptRoot "..\android-app\audio-capture\src\main\cpp\third_party\opus"
} else {
    $null
}
$opusCandidates = @(
    $env:OPUS_SOURCE_DIR,
    $(if ($cacheRoot) { Join-Path $cacheRoot "refs\opus" }),
    "D:\Caches\refs\opus",
    $repoOpusVendor
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

foreach ($opusDir in $opusCandidates) {
    if (Test-Path (Join-Path $opusDir "CMakeLists.txt")) {
        $env:OPUS_SOURCE_DIR = (Resolve-Path $opusDir).Path
        break
    }
}

# 5. Prepend resolved tool directories onto PATH
$pathAdditions = @()
if ($env:JAVA_HOME) { $pathAdditions += (Join-Path $env:JAVA_HOME "bin") }
if ($env:ANDROID_HOME) { $pathAdditions += (Join-Path $env:ANDROID_HOME "platform-tools") }
if ($env:USERPROFILE) { $pathAdditions += (Join-Path $env:USERPROFILE ".bun\bin") }

# Iterate in reverse so JAVA_HOME\bin stays at the front of PATH
[array]::Reverse($pathAdditions)
foreach ($p in $pathAdditions) {
    if ((Test-Path $p) -and ($env:PATH -notlike "*$p*")) {
        $env:PATH = "$p;$env:PATH"
    }
}

Write-Host "[env-setup] GRADLE_USER_HOME=$($env:GRADLE_USER_HOME)"
Write-Host "[env-setup] ANDROID_USER_HOME=$($env:ANDROID_USER_HOME)"
Write-Host "[env-setup] BUN_INSTALL_CACHE_DIR=$($env:BUN_INSTALL_CACHE_DIR)"
Write-Host "[env-setup] NPM_CONFIG_CACHE=$($env:NPM_CONFIG_CACHE)"
Write-Host "[env-setup] PLAYWRIGHT_BROWSERS_PATH=$($env:PLAYWRIGHT_BROWSERS_PATH)"
Write-Host "[env-setup] JAVA_HOME=$($env:JAVA_HOME)"
Write-Host "[env-setup] ANDROID_HOME=$($env:ANDROID_HOME)"
Write-Host "[env-setup] OPUS_SOURCE_DIR=$($env:OPUS_SOURCE_DIR)"
