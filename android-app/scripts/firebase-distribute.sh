#!/bin/sh
# Builds a release APK and uploads it to Firebase App Distribution, which emails the testers.
#   One-time: firebase login, FIREBASE_APP_ID in .env, release signing (README → Release signing).
#   Usage:    npm run android:distribute -- "What changed in this build"
set -e

cd "$(dirname "$0")/.."
APP_ID=$(grep -E '^FIREBASE_APP_ID=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
TESTER_GROUPS=$(grep -E '^FIREBASE_TESTER_GROUPS=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
API_URL=$(grep -E '^VITE_API_URL=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
NOTES=${1:-"Build $(git rev-parse --short HEAD 2>/dev/null || echo local) – $(date '+%Y-%m-%d %H:%M')"}

[ -n "$APP_ID" ] || { echo "Set FIREBASE_APP_ID in .env (Firebase console → Project settings → Your apps → App ID)."; exit 1; }
[ -f android/keystore.properties ] || { echo "No android/keystore.properties: set up release signing first (README → Release signing)."; exit 1; }
case "$API_URL" in
  https://*) ;;
  *) echo "VITE_API_URL is $API_URL. Testers' phones need the live https backend; release builds block http."; exit 1 ;;
esac

npm run android:sync
(cd android && ./gradlew assembleRelease)

firebase appdistribution:distribute android/app/build/outputs/apk/release/app-release.apk \
  --app "$APP_ID" \
  --groups "${TESTER_GROUPS:-testers}" \
  --release-notes "$NOTES"
