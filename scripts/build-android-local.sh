#!/usr/bin/env bash
set -euo pipefail

# A local debug APK only. No EAS, publishing, store signing, or device mutation.
project_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$project_root"
if [[ -z "${JAVA_HOME:-}" ]]; then
  local_jdk="$HOME/.local/jdks/amazon-corretto-21.jdk/Contents/Home"
  if [[ -x "$local_jdk/bin/java" ]]; then
    export JAVA_HOME="$local_jdk"
  else
    printf '%s\n' 'Set JAVA_HOME to an installed JDK 21 before building.' >&2
    exit 1
  fi
fi
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
if [[ ! -d "$ANDROID_HOME/platforms" || ! -x "$JAVA_HOME/bin/java" ]]; then
  printf '%s\n' 'An installed Android SDK and JDK are required; check ANDROID_HOME and JAVA_HOME.' >&2
  exit 1
fi
export EXPO_NO_TELEMETRY=1
export CI=1
npm exec --workspace mobile -- expo prebuild --platform android --no-install
cd apps/mobile/android
./gradlew :app:assembleDebug \
  -PreactNativeArchitectures=arm64-v8a \
  -PreactNativeDevServerPort=8088 \
  --max-workers=4 --console=plain
