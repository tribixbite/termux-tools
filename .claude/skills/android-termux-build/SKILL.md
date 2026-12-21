---
name: android-termux-build
description: Use when building an Android app (Gradle, React Native, Kotlin) natively on Termux ARM64, especially on AAPT2 errors from Maven's x86_64 aapt2 or when wiring up a build-and-install script.
---

# Android Development on Termux ARM64

## AAPT2 Configuration
The Maven-provided aapt2 is an x86_64 binary that cannot run on ARM64 Termux.
A qemu-wrapped aapt2 must be configured via **`~/.gradle/gradle.properties`** (user-global, not committed to any repo):

```properties
# Machine-specific: qemu-wrapped aapt2 for ARM64 Termux builds
android.aapt2FromMavenOverride=/data/data/com.termux/files/home/git/Embeddy/tools/aapt2/aapt2
```

**NEVER** put `android.aapt2FromMavenOverride` in a project's `gradle.properties` — it will break CI runners (ubuntu-latest, etc.) that don't have the Termux-specific path. The `~/.gradle/gradle.properties` approach applies to all Android Gradle projects on this device without polluting any repo.

## Building
With aapt2 configured globally, `./gradlew assembleDebug` and `./gradlew assembleRelease` work directly:

```bash
./gradlew assembleDebug             # Debug build
./gradlew assembleRelease           # Release build (all ABI splits)
./gradlew testDebugUnitTest         # Run unit tests
```

If a `build-and-install.sh` script exists, it may handle additional steps (web build, Capacitor sync, multi-tier install).

## ADB Wireless Workflow
ADB auto-reconnects every 5 minutes via cron. Manual reconnect:
```bash
adb devices                       # Check connection
adb connect localhost:5555        # Reconnect if needed
pwrup                             # Scan and connect all ADB ports (bash alias)
```

### ADB Best Practices
- After changing UI/settings for tests, **restore original state** ("leave no trace")
- Never reboot device or clear app data without explicit permission
- Always grep existing logcat before clearing — verify timestamps match current test
- Screenshot capture: `adb shell screencap -p /sdcard/screenshot.png`

## APK Installation
Priority order:
1. `adb install -r app/build/outputs/apk/debug/app-debug.apk` (wireless ADB)
2. `termux-open app/build/outputs/apk/debug/app-debug.apk` (opens Android installer)
3. Manual copy to Downloads, install from file manager

## Capacitor Hybrid Apps
For web apps wrapped with Capacitor:
```bash
bun run build                     # Build web assets
npx cap sync android              # Sync to android/ directory
./gradlew assembleDebug           # Build APK
```

## APK Signing
Release builds use keystore configured via environment variables:
```bash
$RELEASE_KEYSTORE                 # Path to .keystore file
$RELEASE_KEYSTORE_PASSWORD        # Keystore password
$RELEASE_KEY_ALIAS                # Key alias
$RELEASE_KEY_PASSWORD             # Key password
```

## CI Compatibility
When setting up a new Android project with GitHub Actions CI:
- Keep `gradle.properties` free of machine-specific paths
- Machine-specific overrides (aapt2, sdk.dir, ndk.dir) go in `local.properties` (gitignored) or `~/.gradle/gradle.properties` (user-global)
- CI runners provide their own JDK, Android SDK, and aapt2 via Maven

## Project Documentation
For Android projects, maintain specs in `docs/specs/` with a `docs/specs/README.md` table of contents. Update specs when architecture or features change.
