#!/bin/sh
# Local testing with APP_MAGIC_LINK=on: opens the last emailed sign-in link inside the app
# on the running Android emulator (or the one connected phone).
#
# Needs the local backend running with ALLOW_DEV_TOKENS=true (backend/.env).
# Usage: request a sign-in link in the app, then run `npm run android:login-link`.
set -e

cd "$(dirname "$0")/.."
API_URL=$(grep -E '^VITE_API_URL=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
API_URL=${API_URL:-http://10.0.2.2:5000}
# 10.0.2.2 is the Mac only from inside the emulator; from this Mac it is localhost.
HOST_API_URL=$(printf '%s' "$API_URL" | sed 's#//10\.0\.2\.2#//localhost#')

RESPONSE=$(curl -fsS "$HOST_API_URL/api/auth/dev-last-link") || {
  echo "Could not reach $HOST_API_URL/api/auth/dev-last-link."
  echo "Start the backend and set ALLOW_DEV_TOKENS=true in backend/.env."
  exit 1
}

TOKEN=$(printf '%s' "$RESPONSE" | node -e '
  let raw = "";
  process.stdin.on("data", (chunk) => { raw += chunk; });
  process.stdin.on("end", () => {
    const { link } = JSON.parse(raw || "{}");
    if (!link) process.exit(2);
    const token = new URL(link).searchParams.get("token");
    if (!token) process.exit(2);
    process.stdout.write(encodeURIComponent(token));
  });
') || {
  echo "No sign-in link yet. Enter your email on the app's login screen first."
  exit 1
}

adb shell am start -a android.intent.action.VIEW \
  -d "'chabadbedford://verify-login?token=$TOKEN'" org.chabadbedford.memberportal >/dev/null
echo "Opened the sign-in link in the app."
