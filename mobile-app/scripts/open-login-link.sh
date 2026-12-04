#!/bin/sh
# Local testing: opens the last emailed sign-in link inside the app on the booted iOS Simulator.
# Email links open in Safari, not the app, so this hands the same token to the app instead.
#
# Needs the local backend running with ALLOW_DEV_TOKENS=true (backend/.env).
# Usage: request a sign-in link in the app, then run `npm run ios:login-link`.
set -e

cd "$(dirname "$0")/.."
API_URL=$(grep -E '^VITE_API_URL=' .env 2>/dev/null | tail -1 | cut -d= -f2-)
API_URL=${API_URL:-http://localhost:5000}

RESPONSE=$(curl -fsS "$API_URL/api/auth/dev-last-link") || {
  echo "Could not reach $API_URL/api/auth/dev-last-link."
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

xcrun simctl openurl booted "chabadbedford://verify-login?token=$TOKEN"
echo "Opened the sign-in link in the app on the Simulator."
