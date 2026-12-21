# Local native builds

The mobile client uses Expo SDK 58, React Native 0.88.1 and the same local API as the website. Native projects are generated from `apps/mobile/app.json`; do not hand-edit the ignored `android` or `ios` directories. This follows [Expo Continuous Native Generation](https://docs.expo.dev/workflow/continuous-native-generation).

The checked-in dependency manifest and lockfile align Expo 58.1.1, expo-router 58.0.34, expo-file-system 58.0.16 and expo-system-ui 58.0.7. A redundant Expo-specific nested override kept npm resolving the older Expo version during alignment; removing that redundant entry allowed a normal install to converge. The fingerprint/minimatch overrides remain. Use `npm ci` for repeatable installs; do not use `--force` or `--legacy-peer-deps` to hide an incompatible tree.

## Android

Run `npm run build:android:local` from the repository root. The script runs Android prebuild and Gradle `assembleDebug` for ARM64, with Metro on port 8088. It does not install the APK, launch a device, publish, use EAS, or create store signing credentials. The APK is generated at `apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk` and uses the generated development signing key. It is not a release artifact.

Set `JAVA_HOME` to JDK 21 and `ANDROID_HOME` to an installed Android SDK. On this Mac, the script can use the existing user-local Corretto 21 installation and Android SDK. The generated SDK 58 project selects build tools 37.0.0, compile SDK 37, target SDK 36, minimum SDK 24, NDK 27.1.12297006 and Gradle 9.4.1. The compiler/plugin versions remain controlled by the installed Expo/React Native dependencies.

Start Metro with `npm run dev:mobile -- --port 8088`. It must bind only to localhost. For a booted local emulator, forward Metro with `adb -s emulator-5554 reverse tcp:8088 tcp:8088`, then install the APK with `adb -s emulator-5554 install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`. Substitute the serial reported by `adb devices` when different. Launch the installed app through the emulator UI. Repeat the Metro forwarding after restarting the emulator.

The default Android API address is `http://10.0.2.2:4100/api`, the emulator route to the host loopback interface. This does not require exposing the API to the LAN. A physical Android device needs explicitly configured USB port forwarding and a loopback API override; the emulator build is not evidence that a physical device works.

The app uses the system document picker and private app cache. Legacy broad external-storage permissions are blocked in app configuration; inspect the final merged manifest after changing native dependencies. Debug builds permit local HTTP. Do not copy debug networking or development signing into a public release.

## iOS

`npm run ios --workspace mobile` invokes Expo's local native build. Full Xcode, CocoaPods and an installed iOS simulator runtime are required. Command Line Tools alone cannot compile/run this client. The current Mac has Command Line Tools selected and no full Xcode, CocoaPods or simulator runtime. iOS prebuild without dependency installation passes; actual compilation and device verification remain open. Expo Doctor currently passes 19/20 checks, with the missing CocoaPods check outstanding.

## Installed Android verification — 3 December 2026

The ARM64 debug APK was built locally and installed in the dedicated `Pitchside_Local_API36` Pixel 7 emulator (API 36, Google APIs ARM64 image). The installed app uses Fabric/Hermes and the retained local API. No Expo Go, hosted build, release signing or cloud upload was used.

Synthetic practitioner, owner, manager, finance and administrator accounts were exercised through the native UI. Checks cover sign-in/sign-out, practitioner session restoration after an emulator restart, account-specific profile data, owner request visibility, and owner-only team controls absent for manager/finance. Admin password sign-in requires TOTP; changing navigation tabs did not bypass the challenge, and a valid code unlocked the session. Operational administrator queues remain in the web panel; this is not a claim of native admin-panel parity.

The system document picker selected a synthetic PNG without broad storage permission. The private preview passed local ClamAV scanning; one `profile.photo_updated` inbox event matched an accepted local SMTP capture. Opening its link returned to the profile, explicit Mark all read persisted, and the photo remained after restart. The temporary picker cache copy was absent after upload. All five temporary accounts, their domain records and two matching local email captures were removed; the source PNG was removed from the emulator Downloads directory.

Native testing exposed an inherited scroll offset after switching from a long signed-in profile to the login form. The scroll container now remounts on account change and resets its tracked offset; handled taps remain available when the keyboard is open. Subsequent owner/finance/manager/admin sign-outs returned to the top of the login form. Emulator keyboard injection occasionally produced malformed test input; screenshots confirmed and corrected the input before sign-in.

A transient development warning toast from an earlier session was not reproduced. React Native DevTools showed no warning/error on the final clean reload; its original cause is not established. Physical-device keyboard/autofill, accessibility, interrupted-network behavior, native sharing/export, push and signed release testing remain open. Detailed evidence is in `output/implementation/native-android-verification.json`.

## Verification boundary

The subsequent [session recovery checkpoint](native-session-recovery.md) adds shared refresh coordination, stale-account response rejection, secure-storage recovery and an actual Android outage/sign-out test. Its results are separate from the initial installed-app checkpoint above.

An Android/iOS JavaScript export verifies bundling, not native compilation. An Android debug APK verifies compilation, not startup, device features, role workflows or store readiness. Record each of those checks independently. Native push delivery, real-device keychain/keystore behavior, system file selection/sharing, interrupted network flows and signed release builds need explicit evidence before release.

The [native push lifecycle checkpoint](native-push-lifecycle.md) rebuilt and installed the Android debug APK with Expo Notifications, verified the Android permission dialog and device revocation controls, and exported both native JavaScript bundles. Provider delivery and actual iOS compilation remain unverified.

## Current build checkpoint — 8 December 2026

The current local Android prebuild and debug compile passed (353 tasks), and the APK installed successfully in `Pitchside_Local_API36`. Android/iOS/Web exports, mobile typecheck and Expo lint passed. The installed debug APK continues to load JavaScript from local Metro; it is not a standalone or store-signed release. The native APK hash is unchanged because the recent changes affect JavaScript rather than native dependencies. Current exported bundle hashes are recorded separately.

The emulator booted, but the current computer-control tool did not expose its window and could not bind the known QEMU executable. Therefore no current native login, booking or navigation interaction is claimed. Full Xcode and `simctl` remain unavailable. See current build evidence (local artifact); earlier native UI results are historical and do not replace current acceptance.
