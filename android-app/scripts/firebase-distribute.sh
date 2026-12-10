#!/bin/sh
# Builds an APK and uploads it to Firebase App Distribution, which emails the testers.
#   One-time: firebase login, FIREBASE_APP_ID in .env, release signing (README → Release signing).
#   Usage:    npm run android:distribute -- "What changed in this build"
#   Debug:    npm run android:distribute:debug -- "What changed"
#             Signed with this Mac's debug key (~/.android/debug.keystore), no release key needed.
#             Sign-in links open the app while assetlinks.json lists that key's SHA-256.
set -e

VARIANT=release
if [ "$1" = "--debug" ]; then VARIANT=debug; shift; fi

cd "$(dirname "$0")/.."

# Capacitor 7 needs Java 21+; use Android Studio's bundled JDK when the current Java is older.
STUDIO_JDK="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/}java"
JAVA_MAJOR=$("$JAVA_BIN" -version 2>&1 | head -1 | sed -E 's/.*version "([0-9]+).*/\1/')
case "$JAVA_MAJOR" in ''|*[!0-9]*) JAVA_MAJOR=0 ;; esac
if [ "$JAVA_MAJOR" -lt 21 ] && [ -d "$STUDIO_JDK" ]; then export JAVA_HOME="$STUDIO_JDK"; fi
APP_ID=$(grep -E '^FIREBASE_APP_ID=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
TESTER_GROUPS=$(grep -E '^FIREBASE_TESTER_GROUPS=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
API_URL=$(grep -E '^VITE_API_URL=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
NOTES=${1:-"Build $(git rev-parse --short HEAD 2>/dev/null || echo local) – $(date '+%Y-%m-%d %H:%M')"}

[ -n "$APP_ID" ] || { echo "Set FIREBASE_APP_ID in .env (Firebase console → Project settings → Your apps → App ID)."; exit 1; }
[ "$VARIANT" = debug ] || [ -f android/keystore.properties ] || { echo "No android/keystore.properties: set up release signing first (README → Release signing)."; exit 1; }
case "$API_URL" in
  https://*) ;;
  *) echo "VITE_API_URL is $API_URL. Testers' phones need the live https backend; release builds block http."; exit 1 ;;
esac

npm run android:sync
if [ "$VARIANT" = debug ]; then
  (cd android && ./gradlew assembleDebug)
else
  (cd android && ./gradlew assembleRelease)
fi

firebase appdistribution:distribute "android/app/build/outputs/apk/$VARIANT/app-$VARIANT.apk" \
  --app "$APP_ID" \
  --groups "${TESTER_GROUPS:-testers}" \
  --release-notes "$NOTES"
