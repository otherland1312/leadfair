#!/usr/bin/env bash
# Build the app as an x86_64 release APK for the emulator.
#   build-android.sh en1      the fixture build: fixture frame source, layout probe and cleartext HTTP to the
#                             emulator's host (10.0.2.2), installed on $ANDROID_SERIAL (NO_INSTALL=1: build only)
#   build-android.sh store    a store-like release without any of these, verified and not installed
# Env: EXPO_PUBLIC_API_URL (default http://10.0.2.2:8891, the device backend), ANDROID_ENV (SDK paths, default
# ~/Android/env.sh if it exists). Needs the Android SDK and a JDK 17.
set -euo pipefail
variant=${1:-en1}
ANDROID_ENV=${ANDROID_ENV:-$HOME/Android/env.sh}
# shellcheck disable=SC1090
if [ -f "$ANDROID_ENV" ]; then source "$ANDROID_ENV"; fi
M=$(cd "$(dirname "$0")/../.." && pwd)
cd "$M"
if [ "$variant" = en1 ]; then export LEADFAIR_EN1=1 EXPO_PUBLIC_EN1=1; EN1PROP=-PleadfairEn1=true; else export LEADFAIR_EN1=0 EXPO_PUBLIC_EN1=0; EN1PROP=-PleadfairEn1=false; fi
# prebuild every time: the config plugin sets or removes the fixture flag and cleartext (no stale manifest)
CI=1 npx expo prebuild --platform android --no-install >/dev/null
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
export EXPO_PUBLIC_API_URL=${EXPO_PUBLIC_API_URL:-http://10.0.2.2:8891}
cd android
NODE_ENV=production ./gradlew assembleRelease $EN1PROP -PreactNativeArchitectures=x86_64 --console=plain
apk=app/build/outputs/apk/release/app-release.apk
BT=$(ls -d "$ANDROID_HOME"/build-tools/* | tail -1)
manifest=$("$BT/aapt2" dump xmltree --file AndroidManifest.xml "$apk")
has_class=$(unzip -p "$apk" 'classes*.dex' | grep -c "cardcapture/en1/FixtureSource" || true)
has_probe=$(unzip -p "$apk" 'classes*.dex' | grep -c "cardcapture/en1/LayoutProbe" || true)
if [ "$variant" = store ]; then
  if echo "$manifest" | grep -q "app.leadfair.en1"; then echo "FAIL: store build carries the fixture flag"; exit 1; fi
  if echo "$manifest" | grep -q "usesCleartextTraffic"; then echo "FAIL: store build allows cleartext"; exit 1; fi
  if [ "$has_class" != 0 ]; then echo "FAIL: store build contains the fixture source"; exit 1; fi
  if [ "$has_probe" != 0 ]; then echo "FAIL: store build contains the layout probe"; exit 1; fi
  echo "store build verified: no fixture flag, no cleartext, no fixture source, no layout probe ($(du -h "$apk" | cut -f1))"
  exit 0
fi
[ "$has_class" != 0 ] || { echo "FAIL: fixture build lacks the fixture source"; exit 1; }
[ "$has_probe" != 0 ] || { echo "FAIL: fixture build lacks the layout probe"; exit 1; }
[ "${NO_INSTALL:-0}" = 1 ] && { echo "built en1 (not installed): $apk"; exit 0; }
: "${ANDROID_SERIAL:?set ANDROID_SERIAL to the emulator to install on, or NO_INSTALL=1}"
adb -s "$ANDROID_SERIAL" install -r "$apk"
adb -s "$ANDROID_SERIAL" shell pm grant app.leadfair.capture android.permission.CAMERA
echo "installed en1 on $ANDROID_SERIAL ($(du -h "$apk" | cut -f1))"
