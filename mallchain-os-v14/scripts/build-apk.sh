#!/usr/bin/env bash
# Build the signed Android APK.
#
# Order matters: the web bundle must be copied into the native shell BEFORE the
# release APK is staged into dist/downloads. Staging first makes `cap copy`
# embed the previous APK inside the next one, which doubles the file every run.
set -euo pipefail
cd "$(dirname "$0")/.."

export JAVA_HOME="${JAVA_HOME:-/home/elle_bryson/android-build/java/usr/lib/jvm/java-21-openjdk-amd64}"
export ANDROID_HOME="${ANDROID_HOME:-$(sed -n 's|^sdk.dir=||p' android/local.properties)}"
export PATH="$JAVA_HOME/bin:$PATH"

npm run build:web
npx cap sync android
(cd android && ./gradlew assembleRelease)
mkdir -p release/android
cp android/app/build/outputs/apk/release/app-release.apk release/android/mallchain-android.apk
node scripts/stage-app-downloads.mjs
