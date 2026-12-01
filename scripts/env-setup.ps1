# Relocate all build, SDK, and package caches off C: onto D:\Caches\ and E:\AI_Hub\temp
$dirs = @(
    "D:\Caches\gradle",
    "D:\Caches\android",
    "D:\Caches\bun",
    "D:\Caches\npm-cache",
    "D:\Caches\ms-playwright",
    "D:\Caches\wt",
    "D:\Caches\refs",
    "E:\AI_Hub\temp"
)
foreach ($d in $dirs) {
    if (-not (Test-Path $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

$env:GRADLE_USER_HOME        = "D:\Caches\gradle"
$env:ANDROID_USER_HOME       = "D:\Caches\android"
$env:ANDROID_HOME            = "D:\Dev\Android\Sdk"
$env:ANDROID_SDK_ROOT        = "D:\Dev\Android\Sdk"
# LibericaNIK-Full-23-OpenJDK-21 is GraalVM-based and fails AGP JdkImageTransform (jlink jdk.internal.vm.ci).
# Prefer standard HotSpot Temurin JDK 23 when available on this workstation.
if (Test-Path "C:\Users\Chouwzi\.jdks\temurin-23.0.2\bin\java.exe") {
    $env:JAVA_HOME = "C:\Users\Chouwzi\.jdks\temurin-23.0.2"
} else {
    $env:JAVA_HOME = "C:\Program Files\BellSoft\LibericaNIK-Full-23-OpenJDK-21"
}
$env:BUN_INSTALL_CACHE_DIR   = "D:\Caches\bun"
$env:NPM_CONFIG_CACHE        = "D:\Caches\npm-cache"
$env:PLAYWRIGHT_BROWSERS_PATH = "D:\Caches\ms-playwright"
$env:TEMP                    = "E:\AI_Hub\temp"
$env:TMP                     = "E:\AI_Hub\temp"

$pathAdditions = @(
    "$env:JAVA_HOME\bin",
    "$env:ANDROID_HOME\platform-tools",
    "$env:USERPROFILE\.bun\bin"
)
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
