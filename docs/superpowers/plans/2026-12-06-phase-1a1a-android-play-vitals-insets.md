# Phase 1A.1a: Android Play Store Compliance, Vitals, OEM Recovery & Single Inset Seam Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate every Google Play Store submission blocker, Android Vitals wake-lock penalty, hardcoded Windows native path, and edge-to-edge double-padding hazard in `android-app/` within one focused vertical slice (`<= 25` files) without touching the WebView wire contract yet.

**Architecture:** Harden the Android build, native NDK/ONNX toolchain, background services, Room schema export, and edge-to-edge inset seam inside `android-app/` plus its CI/release workflows. Cold-start crash recovery (`InterruptedLectureReconciler`) and `ApplicationExitInfo` OEM guidance stay purely inside `:app` so Slice `1A.1a` avoids premature wire-contract edits ahead of Slice `1A.3c`.

**Architecture Diagram:**

```mermaid
flowchart TD
    subgraph Build["Build & Play Compliance"]
        TOML["libs.versions.toml (AGP 8.13.2, ONNX 1.24.3, Room 2.8.5, Coroutines 1.10.2)"]
        APP["app/build.gradle.kts (targetSdk 36, R8 release, proguard-rules.pro)"]
        CMAKE["audio-capture/CMakeLists.txt (OPUS_SOURCE_DIR -> third_party -> FetchContent v1.5.2)"]
        CI["ci.yml + release.yml (build-tools 36.0.0 + 16KB ELF readelf gate)"]
    end

    subgraph Runtime["Vitals, Storage & Insets"]
        SVC["LectureCaptureService (no 4h PARTIAL_WAKE_LOCK + onTimeout)"]
        ENG["SileroOpusAudioEngine (ReentrantLock/Condition pause wait)"]
        WRK["OutboxDrainWorker (KEEP + FOREGROUND_SERVICE_TYPE_DATA_SYNC)"]
        REC["InterruptedLectureReconciler + ApplicationExitInfo -> Native Recovery"]
        DB["NotebookDatabase (exportSchema = true + room-testing)"]
        INSET["MainActivity + SystemBarsSync (enableEdgeToEdge + CONSUMED Single Inset Seam)"]
    end

    TOML --> APP & CMAKE
    APP --> CI
    REC --> WRK & DB
    SVC --> ENG
```

**Tech Stack:** JDK 21 (Temurin), Gradle `8.14`, AGP `8.13.2`, Kotlin `2.2.21`, KSP `2.2.21-2.0.5`, Android SDK `compileSdk = 36` / `targetSdk = 36` / `buildToolsVersion = "36.0.0"`, `onnxruntime-android` & `onnxruntime` `1.24.3`, `androidx.room` `2.8.5` + `room-testing`, `kotlinx.coroutines` `1.10.2`, NDK `27.0.12077973`, CMake `3.22.1`, `xiph/opus v1.5.2` (`ddbe48383984d56acd9e1ab6a090c54ca6b735a6`).

**Spec:** [2026-12-06-multi-platform-architecture-design.md](file:///e:/Projects/VoiceNote/docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md) (Slice 1A.1 — split into `1A.1a` Play/Vitals/Insets here and `1A.1b` Candidate 4 deepening next to stay strictly `<= 25` files/PR).

## Global Constraints

- Zero Jetpack Compose dependencies in `android-app/` (`android-app/AGENTS.md`).
- Preserve Gradle `-Xmx1536m` and Kotlin daemon `-Xmx768m` memory ceilings (`android-app/gradle.properties`).
- Keep `<= 25` changed files in this PR; do **not** touch `web-canvas/`, `chrome-extension/`, `android-app/core-model/`, or `tests/e2e/`.
- Zero emojis and zero banned internal jargon (`VAD`, `TipTap`, `SQLite`, `Outbox`, `Room`, `NDK`, `Opus`, `WorkManager`, `CAS`) in any user-facing Android notification/dialog copy.
- Zero secrets or hardcoded signing passwords committed to `android-app/app/build.gradle.kts` (read release keystore credentials exclusively from environment variables).
- Run `node scripts/verify.mjs --android --check-gitflow` (and `./gradlew :app:assembleRelease` R8 smoke) before opening the PR.

## Review Focus

1. **Paused capture stop/resume deadlock:** Replacing `Thread.sleep(10L)` with `ReentrantLock`/`Condition` in `SileroOpusAudioEngine` must wake immediately on BOTH `resumeCapture()` AND `stopCapture()` (and never drop `pendingPauseAck` if stopped while pausing) — pinned in Task 3.
2. **Release R8 stripping serialization/ONNX/Room/Media3 reflection classes:** `isMinifyEnabled = true` on `release` can silently break `kotlinx.serialization`, `OnnxSileroVadEngine`, `Room` KSP adapters, or `Media3` unless `proguard-rules.pro` keeps them and `:app:assembleRelease` succeeds cleanly — pinned in Task 1.
3. **Cold-start reconciliation falsely closing an active recording:** `InterruptedLectureReconciler` must skip any lecture where `isActivelyCapturing(lecture.id)` is true and must only trigger OEM recovery guidance when BOTH an interrupted lecture was reconciled AND an abnormal exit occurred newer than `SessionStateStore.lastAcknowledgedExitTimestampMs` — pinned in Task 4.
4. **Play Policy static scan still catching `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`:** Removing the manifest `<uses-permission>` alone fails Play review if `PermissionHelper.kt:101` still constructs `Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` — pinned in Task 2.
5. **Android API 34+ `OutboxDrainWorker` FGS crash:** Expedited `WorkManager` workers throw `MissingForegroundServiceTypeException` on API 34+ unless `ForegroundInfo` passes `ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC` and `AndroidManifest.xml` declares `FOREGROUND_SERVICE_DATA_SYNC` + `SystemForegroundService` — pinned in Task 2.

---

### Task 1: Android Toolchain, 16 KB ONNX `1.24.3`, Reproducible Opus CMake, Release R8 & CI 16 KB ELF Gate

**Files:**
- Modify: `android-app/gradle/libs.versions.toml`
- Modify: `android-app/app/build.gradle.kts`
- Create: `android-app/app/proguard-rules.pro`
- Modify: `android-app/audio-capture/build.gradle.kts`
- Modify: `android-app/audio-capture/src/main/cpp/CMakeLists.txt`
- Modify: `android-app/notebook-store/build.gradle.kts`
- Modify: `android-app/ai-pipeline/build.gradle.kts`
- Modify: `android-app/audio-playback/build.gradle.kts`
- Modify: `.github/workflows/ci.yml`
- Modify: `.github/workflows/release.yml`

**Interfaces:**
- Produces: Gradle version catalog entries `onnxruntime-jvm`, `androidx-room-testing`; reproducible `OPUS_SOURCE_DIR` / `third_party/opus` / `FetchContent` CMake build; `release` buildType with R8 + env-driven signing; CI `readelf` 16 KB alignment check on `app-debug.apk`.

- [ ] **Step 1: Update `android-app/gradle/libs.versions.toml` versions and libraries**
  - Pin `agp = "8.13.2"`, `coroutines = "1.10.2"` (remove separate `coroutinesTest` and point `kotlinx-coroutines-test` to `version.ref = "coroutines"`), `room = "2.8.5"`, `onnxruntime = "1.24.3"`.
  - Add library entries:
    - `androidx-room-testing = { module = "androidx.room:room-testing", version.ref = "room" }`
    - `onnxruntime-jvm = { module = "com.microsoft.onnxruntime:onnxruntime", version.ref = "onnxruntime" }`

- [ ] **Step 2: Bump `targetSdk = 36`, `buildToolsVersion = "36.0.0"`, and add `release` R8/signing config**
  - Set `buildToolsVersion = "36.0.0"` in all 5 Android module Gradle files: `app`, `audio-capture`, `notebook-store`, `ai-pipeline`, `audio-playback`.
  - In `android-app/app/build.gradle.kts`:
    - Change `targetSdk = 35` → `targetSdk = 36`.
    - Add `signingConfigs { create("release") { ... } }` reading `VOICENOTE_KEYSTORE_PATH`, `VOICENOTE_KEYSTORE_PASSWORD`, `VOICENOTE_KEY_ALIAS`, `VOICENOTE_KEY_PASSWORD` from `System.getenv(...)` (only attaching `signingConfig` to `release` when keystore path is non-blank so unsigned CI/local R8 checks still build).
    - Add `buildTypes { release { isMinifyEnabled = true; isShrinkResources = true; proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro") } }`.
  - Create `android-app/app/proguard-rules.pro` preserving: `kotlinx.serialization` generated serializers/companion `serializer()` methods, `com.voicenote.core.model.**`, `ai.onnxruntime.**`, `com.voicenote.audiocapture.opus.JniOpusFrameEncoder` native methods, `androidx.room.**` & `com.voicenote.store.db.**`, `androidx.media3.**`, and `okhttp3.**` (suppressing benign missing-class warnings for optional OkHttp Conscrypt/BouncyCastle/OpenJSSE).

- [ ] **Step 3: Remove hardcoded `D:/Caches/refs/opus` and pin `libs.onnxruntime.jvm`**
  - In `android-app/audio-capture/build.gradle.kts`:
    - Replace `testImplementation("com.microsoft.onnxruntime:onnxruntime:1.20.0")` with `testImplementation(libs.onnxruntime.jvm)`.
    - Only pass `-DOPUS_SOURCE_DIR=...` to CMake when `System.getenv("OPUS_SOURCE_DIR")` is non-blank (removing the `"D:/Caches/refs/opus"` fallback).
  - In `android-app/audio-capture/src/main/cpp/CMakeLists.txt`:
    - Resolve Opus source in priority order: (1) non-empty `OPUS_SOURCE_DIR` if `${OPUS_SOURCE_DIR}/CMakeLists.txt` exists, (2) `${CMAKE_CURRENT_SOURCE_DIR}/third_party/opus` if `CMakeLists.txt` exists, (3) `include(FetchContent)` with `FetchContent_Declare(opus GIT_REPOSITORY https://github.com/xiph/opus.git GIT_TAG ddbe48383984d56acd9e1ab6a090c54ca6b735a6 GIT_SHALLOW TRUE)` and `FetchContent_MakeAvailable(opus)`.

- [ ] **Step 4: Update `.github/workflows/ci.yml` and `.github/workflows/release.yml` for `build-tools;36.0.0` + 16 KB ELF gate**
  - Update `"build-tools;35.0.0"` → `"build-tools;36.0.0"` in `.github/workflows/ci.yml:384` and `.github/workflows/release.yml:124`.
  - In `.github/workflows/ci.yml` right after `:app:assembleDebug`, add a step `Verify 16 KB ELF alignment in APK` that unzips `lib/arm64-v8a/*.so` from `android-app/app/build/outputs/apk/debug/app-debug.apk` and checks via `$ANDROID_HOME/ndk/27.0.12077973/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf -lW` that every `LOAD` segment has `Align >= 0x4000` (16384 bytes), exiting non-zero on any 4 KB-aligned `.so`.

- [ ] **Step 5: Verify Gradle unit tests, Debug APK, and Release R8 build**
  - Ensure `build-tools;36.0.0` is available locally (Gradle auto-downloads it when Android SDK licenses are accepted; otherwise run `"$env:ANDROID_HOME\cmdline-tools\latest\bin\sdkmanager.bat" "build-tools;36.0.0"`).
  - Run (in `android-app/`, with `OPUS_SOURCE_DIR=D:/Caches/refs/opus` locally if present, or testing `FetchContent` fallback):
    `.\gradlew.bat :core-model:test :audio-capture:testDebugUnitTest :app:assembleDebug :app:assembleRelease --no-daemon`
  - Verify 16 KB ELF alignment locally on `app-debug.apk` `lib/arm64-v8a/*.so` using NDK `llvm-readelf.exe`.
  - Expected: All tests PASS, both Debug and R8 Release APKs build cleanly, every `.so` `LOAD` segment reports `Align 0x4000` (or `0x10000`).

- [ ] **Step 6: Commit Task 1**
  - `git add android-app/gradle/libs.versions.toml android-app/app/build.gradle.kts android-app/app/proguard-rules.pro android-app/audio-capture/build.gradle.kts android-app/audio-capture/src/main/cpp/CMakeLists.txt android-app/notebook-store/build.gradle.kts android-app/ai-pipeline/build.gradle.kts android-app/audio-playback/build.gradle.kts .github/workflows/ci.yml .github/workflows/release.yml`
  - `git commit -m "build(android): bump targetSdk 36, 16KB ONNX 1.24.3, R8 release, and portable Opus CMake"`

---

### Task 2: Play Policy Battery Compliance, Vitals Wake-Lock Cleanup & `OutboxDrainWorker` API 34+ Hardening

**Files:**
- Modify: `android-app/app/src/main/AndroidManifest.xml`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/ui/PermissionHelper.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/service/LectureCaptureService.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/service/CaptureNotificationFactory.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/worker/OutboxDrainWorker.kt`
- Modify: `android-app/app/src/test/kotlin/com/voicenote/app/service/LectureCaptureServiceTest.kt`

**Interfaces:**
- Consumes: Existing `CaptureNotificationFactory` and `LectureCaptureCoordinator` contracts.
- Produces: `OutboxDrainWorker.EXISTING_WORK_POLICY = ExistingWorkPolicy.KEEP`, `CaptureNotificationFactory.syncForegroundServiceType(): Int`, `LectureCaptureService.onTimeout(startId, fgsType)` defensive handler, Play-compliant `PermissionHelper.buildBatterySettingsIntent(): Intent`.

- [ ] **Step 1: Write failing unit tests in `LectureCaptureServiceTest.kt`**
  - Add tests verifying:
    - `OutboxDrainWorker.WORK_POLICY` equals `ExistingWorkPolicy.KEEP` (never `REPLACE`).
    - `PermissionHelper.batterySettingsAction()` equals `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` (never `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`).
    - `CaptureNotificationFactory.syncForegroundServiceType(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)` equals `ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC`, and returns `0` on `Build.VERSION_CODES.P`.

- [ ] **Step 2: Run test to verify failure**
  - Run: `.\gradlew.bat :app:testDebugUnitTest --tests "com.voicenote.app.service.LectureCaptureServiceTest" --no-daemon`
  - Expected: FAIL with unresolved symbols (`WORK_POLICY`, `batterySettingsAction`, `syncForegroundServiceType`).

- [ ] **Step 3: Apply minimal Play Policy, Vitals, and WorkManager FGS fixes**
  - `AndroidManifest.xml`:
    - Remove `<uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" />` and manual `<uses-permission android:name="android.permission.WAKE_LOCK" />`.
    - Add `<uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />`.
    - Declare `<service android:name="androidx.work.impl.foreground.SystemForegroundService" android:foregroundServiceType="dataSync" tools:node="merge" />` (add `xmlns:tools="http://schemas.android.com/tools"` on `<manifest>`).
  - `PermissionHelper.kt`:
    - Add `companion object { internal fun batterySettingsAction(): String = Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS }` and update `requestUnrestrictedBattery()` to launch ONLY `Intent(batterySettingsAction())` (zero reference to `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`).
  - `LectureCaptureService.kt`:
    - Delete `wakeLock`, `acquireWakeLock()`, `releaseWakeLock()`, `WAKE_LOCK_TAG`, `WAKE_LOCK_TIMEOUT_MS` (relying on `microphone` FGS + exempt `AudioFlinger` lock during active capture).
    - Override `onTimeout(startId: Int, fgsType: Int)` calling `stopForegroundAndSelf()` defensively for API 35+ FGS timeout compliance.
  - `CaptureNotificationFactory.kt`:
    - Add `internal fun syncForegroundServiceType(sdkInt: Int = Build.VERSION.SDK_INT): Int` returning `ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC` when `sdkInt >= Build.VERSION_CODES.Q`, else `0`.
    - Pass `syncForegroundServiceType()` into `ForegroundInfo(SYNC_NOTIFICATION_ID, notification, type)` when `type != 0`.
  - `OutboxDrainWorker.kt`:
    - Expose `internal val WORK_POLICY: ExistingWorkPolicy = ExistingWorkPolicy.KEEP` and pass `WORK_POLICY` to `enqueueUniqueWork(...)`.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `.\gradlew.bat :app:testDebugUnitTest --tests "com.voicenote.app.service.LectureCaptureServiceTest" --no-daemon`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 2**
  - `git add android-app/app/src/main/AndroidManifest.xml android-app/app/src/main/kotlin/com/voicenote/app/ui/PermissionHelper.kt android-app/app/src/main/kotlin/com/voicenote/app/service/LectureCaptureService.kt android-app/app/src/main/kotlin/com/voicenote/app/service/CaptureNotificationFactory.kt android-app/app/src/main/kotlin/com/voicenote/app/worker/OutboxDrainWorker.kt android-app/app/src/test/kotlin/com/voicenote/app/service/LectureCaptureServiceTest.kt`
  - `git commit -m "fix(android): remove Play-banned battery permission, 4h wake lock, and harden OutboxDrainWorker"`

---

### Task 3: Zero-Spin Pause Wait in `SileroOpusAudioEngine` & Room Schema Export (`exportSchema = true`)

**Files:**
- Modify: `android-app/audio-capture/src/main/kotlin/com/voicenote/audiocapture/SileroOpusAudioEngine.kt`
- Modify: `android-app/audio-capture/src/test/kotlin/com/voicenote/audiocapture/SileroOpusAudioEngineTest.kt`
- Modify: `android-app/notebook-store/build.gradle.kts`
- Modify: `android-app/notebook-store/src/main/kotlin/com/voicenote/store/db/NotebookDatabase.kt`
- Create: `android-app/notebook-store/schemas/com.voicenote.store.db.NotebookDatabase/1.json` (KSP-generated)

**Interfaces:**
- Consumes: `LectureAudioEngine` port (`pauseCapture`, `resumeCapture`, `stopCapture`); `libs.androidx.room.testing`.
- Produces: Zero-spin `ReentrantLock`/`Condition` pause parking in `SileroOpusAudioEngine`; checked-in Room schema `1.json` for future migration testing.

- [ ] **Step 1: Write failing pause-wakeup / stop-while-paused test in `SileroOpusAudioEngineTest.kt`**
  - Add test `pauseParksWorkerWithoutBusySpinAndWakesImmediatelyOnResumeAndStop`: start capture, call `pauseCapture()`, verify worker thread transitions to `Thread.State.WAITING` (proving blocking `Condition.await()`, not `TIMED_WAITING` `Thread.sleep(10L)`), then verify `resumeCapture()` resumes sample processing and a second `pauseCapture()` followed directly by `stopCapture()` exits cleanly within 500 ms.

- [ ] **Step 2: Run test to verify failure**
  - Run: `.\gradlew.bat :audio-capture:testDebugUnitTest --tests "com.voicenote.audiocapture.SileroOpusAudioEngineTest.pauseParksWorkerWithoutBusySpinAndWakesImmediatelyOnResumeAndStop" --no-daemon`
  - Expected: FAIL because worker thread sits in `TIMED_WAITING` (`Thread.sleep(10L)`).

- [ ] **Step 3: Replace `Thread.sleep(10L)` with `ReentrantLock` + `Condition` in `SileroOpusAudioEngine.kt`**
  - Add `private val pauseLock = ReentrantLock()` and `private val pauseCondition = pauseLock.newCondition()`.
  - In `runLoop()`, after completing `pendingPauseAck`, acquire `pauseLock.withLock { while (running.get() && paused.get()) { pauseCondition.await() } }` (catching `InterruptedException` cleanly if stopping).
  - In `resumeCapture()` and `stopCapture()`, update `paused`/`running` and call `pauseLock.withLock { pauseCondition.signalAll() }`.

- [ ] **Step 4: Enable Room `exportSchema = true` and `room-testing`**
  - In `android-app/notebook-store/build.gradle.kts`: add `ksp { arg("room.schemaLocation", "$projectDir/schemas") }` and `testImplementation(libs.androidx.room.testing)`.
  - In `android-app/notebook-store/src/main/kotlin/com/voicenote/store/db/NotebookDatabase.kt`: change `exportSchema = false` → `exportSchema = true`.

- [ ] **Step 5: Run tests and confirm Room schema `1.json` generated**
  - Run: `.\gradlew.bat :audio-capture:testDebugUnitTest :notebook-store:testDebugUnitTest --no-daemon`
  - Verify `android-app/notebook-store/schemas/com.voicenote.store.db.NotebookDatabase/1.json` exists and is valid JSON.
  - Expected: PASS.

- [ ] **Step 6: Commit Task 3**
  - `git add android-app/audio-capture/src/main/kotlin/com/voicenote/audiocapture/SileroOpusAudioEngine.kt android-app/audio-capture/src/test/kotlin/com/voicenote/audiocapture/SileroOpusAudioEngineTest.kt android-app/notebook-store/build.gradle.kts android-app/notebook-store/src/main/kotlin/com/voicenote/store/db/NotebookDatabase.kt android-app/notebook-store/schemas/`
  - `git commit -m "fix(android): park paused capture without CPU spin and enable Room schema export"`

---

### Task 4: Cold-Start `InterruptedLectureReconciler` + `ApplicationExitInfo` OEM Recovery Notification

**Files:**
- Create: `android-app/app/src/main/kotlin/com/voicenote/app/capture/InterruptedLectureReconciler.kt`
- Create: `android-app/app/src/test/kotlin/com/voicenote/app/capture/InterruptedLectureReconcilerTest.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/bridge/SessionStateStore.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/service/CaptureNotificationFactory.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/di/AppGraph.kt`

**Interfaces:**
- Consumes: `NotebookRepository`, `OutboxDrainScheduler`, `SessionStateStore`.
- Produces:
  - `SessionStateStore.lastAcknowledgedExitTimestampMs: Long`
  - `data class AbnormalProcessExit(val timestampMs: Long, val reasonCode: Int, val description: String)`
  - `data class ReconciliationReport(val reconciledLectureIds: List<String>, val enqueuedOutboxDrain: Boolean, val shouldShowOemRecoveryGuidance: Boolean)`
  - `class InterruptedLectureReconciler(repository, isActivelyCapturing, outboxDrainScheduler, sessionStateStore, abnormalExitProvider)` with `suspend fun reconcile(): ReconciliationReport`
  - `CaptureNotificationFactory.postOemRecoveryNotification(context: Context)` (zero banned jargon / zero emojis; tapping opens `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`).

- [ ] **Step 1: Write failing unit tests in `InterruptedLectureReconcilerTest.kt`**
  - Test 1 (`reconcilesStaleRecordingAndPausedLecturesAndSchedulesDrainWhenChunksPending`): seeds 1 `RECORDING` lecture (not active, has pending chunk), 1 `PAUSED` lecture (not active), 1 `RECORDING` lecture where `isActivelyCapturing == true`, and 1 `COMPLETED` lecture. Asserts only the 2 stale lectures transition to `LectureStatus.COMPLETED`, active lecture stays `RECORDING`, and `outboxDrainScheduler` fires once.
  - Test 2 (`triggersOemRecoveryOnceOnlyWhenBothStaleLectureAndNewAbnormalExitExist`): supplies an `AbnormalProcessExit(timestampMs = 5000L, ...)` with `lastAcknowledgedExitTimestampMs = 0L` and 1 stale lecture → asserts `shouldShowOemRecoveryGuidance == true` and `sessionStateStore.lastAcknowledgedExitTimestampMs == 5000L`; second run with same exit timestamp returns `shouldShowOemRecoveryGuidance == false`.
  - Test 3 (`doesNotTriggerOemRecoveryWhenNoStaleLectureWasInterrupted`): abnormal exit exists, all lectures `COMPLETED` → asserts `shouldShowOemRecoveryGuidance == false`.

- [ ] **Step 2: Run test to verify failure**
  - Run: `.\gradlew.bat :app:testDebugUnitTest --tests "com.voicenote.app.capture.InterruptedLectureReconcilerTest" --no-daemon`
  - Expected: FAIL with unresolved `InterruptedLectureReconciler`.

- [ ] **Step 3: Implement `InterruptedLectureReconciler`, `SessionStateStore` exit timestamp, OEM recovery notification, and `AppGraph.warmUpAsync()` hook**
  - Add `var lastAcknowledgedExitTimestampMs: Long` to `SessionStateStore.kt`.
  - Implement `InterruptedLectureReconciler.kt` with a clean `AbnormalExitProvider` lambda; provide `AndroidAbnormalExitProvider(context: Context)` reading `ActivityManager.getHistoricalProcessExitReasons(packageName, 0, 5)` on API 30+ and filtering for abnormal background kills (`REASON_LOW_MEMORY`, `REASON_EXCESSIVE_RESOURCE_USAGE`, `REASON_ANR`, `REASON_CRASH`, `REASON_FREEZER`, `REASON_OTHER`).
  - Add `CaptureNotificationFactory.postOemRecoveryNotification(context: Context)` using plain, jargon-free copy (`"Recording paused unexpectedly"`, `"Tap to keep recording active while the screen is off."`) launching `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`.
  - Wire `interruptedLectureReconciler` in `AppGraph.kt` and invoke it inside `warmUpAsync()`, posting the recovery notification only when `report.shouldShowOemRecoveryGuidance` is true.

- [ ] **Step 4: Run tests to verify pass**
  - Run: `.\gradlew.bat :app:testDebugUnitTest --tests "com.voicenote.app.capture.InterruptedLectureReconcilerTest" --no-daemon`
  - Expected: PASS.

- [ ] **Step 5: Commit Task 4**
  - `git add android-app/app/src/main/kotlin/com/voicenote/app/capture/InterruptedLectureReconciler.kt android-app/app/src/test/kotlin/com/voicenote/app/capture/InterruptedLectureReconcilerTest.kt android-app/app/src/main/kotlin/com/voicenote/app/bridge/SessionStateStore.kt android-app/app/src/main/kotlin/com/voicenote/app/service/CaptureNotificationFactory.kt android-app/app/src/main/kotlin/com/voicenote/app/di/AppGraph.kt`
  - `git commit -m "feat(android): add cold-start interrupted lecture reconciler and OEM recovery notice"`

---

### Task 5: Single Inset Seam (`enableEdgeToEdge()`, `displayCutout()`, Remove Deprecated System Bar Colors)

**Files:**
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/MainActivity.kt`
- Modify: `android-app/app/src/main/kotlin/com/voicenote/app/ui/SystemBarsSync.kt`
- Modify: `android-app/app/src/test/kotlin/com/voicenote/app/service/LectureCaptureServiceTest.kt` (or create `android-app/app/src/test/kotlin/com/voicenote/app/ui/SystemBarsSyncTest.kt` — keep total PR files `<= 25`)

**Interfaces:**
- Produces: `SystemBarsSync.INSET_TYPES: Int` (`WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()`) and zero deprecated `window.statusBarColor` / `window.navigationBarColor` mutations.

- [ ] **Step 1: Write failing unit test checking `SystemBarsSync.INSET_TYPES` includes `displayCutout()`**
  - Verify `(SystemBarsSync.INSET_TYPES and WindowInsetsCompat.Type.displayCutout()) != 0`, `(SystemBarsSync.INSET_TYPES and WindowInsetsCompat.Type.systemBars()) != 0`, and `(SystemBarsSync.INSET_TYPES and WindowInsetsCompat.Type.ime()) != 0`.

- [ ] **Step 2: Run test to verify failure**
  - Run: `.\gradlew.bat :app:testDebugUnitTest --no-daemon`
  - Expected: FAIL with unresolved `INSET_TYPES`.

- [ ] **Step 3: Implement Single Inset Seam in `MainActivity.kt` and `SystemBarsSync.kt`**
  - In `SystemBarsSync.kt`:
    - Expose `internal val INSET_TYPES: Int = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()`.
    - Delete `@Suppress("DEPRECATION") run { window.statusBarColor = ...; window.navigationBarColor = ... }` (retain `rootView.setBackgroundColor(chromeColor)`, `WindowCompat.setDecorFitsSystemWindows(window, false)`, and `WindowInsetsControllerCompat` light/dark appearance flags).
  - In `MainActivity.kt`:
    - Call `enableEdgeToEdge()` right after `super.onCreate(savedInstanceState)` (with `import androidx.activity.enableEdgeToEdge`).
    - Update `ViewCompat.setOnApplyWindowInsetsListener(rootContainer)` to read `insets.getInsets(SystemBarsSync.INSET_TYPES)` and return `WindowInsetsCompat.CONSUMED`.

- [ ] **Step 4: Run full verification suite before PR**
  - Run: `node scripts/verify.mjs --android --check-gitflow`
  - Run: `git diff --stat origin/develop...HEAD` and confirm total changed files `<= 25`.
  - Expected: ALL unit tests across all 6 Android modules + harness audit PASS.

- [ ] **Step 5: Commit Task 5**
  - `git add android-app/app/src/main/kotlin/com/voicenote/app/MainActivity.kt android-app/app/src/main/kotlin/com/voicenote/app/ui/SystemBarsSync.kt android-app/app/src/test/kotlin/com/voicenote/app/service/LectureCaptureServiceTest.kt`
  - `git commit -m "fix(android): adopt enableEdgeToEdge single inset seam with displayCutout support"`
