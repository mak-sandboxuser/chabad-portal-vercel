# Chabad Bedford – iOS app

The member portal as an iPhone app, built with [Capacitor 7](https://capacitorjs.com/docs).

The app runs the **same web portal** from `../frontend` inside a native iOS shell.
`frontend/` and `backend/` are not copied or changed. Every `npm run ios:sync`
rebuilds the app from the current `frontend/` code.

## What you need

- macOS with **Xcode 16** or later
- **Node 20** or later
- The backend running (locally on port 5000, or the live one)

## First-time setup

```sh
cd frontend   && npm install     # the app builds this code
cd ../mobile-app && npm install
cp .env.example .env             # set VITE_API_URL (see below)
npm run ios                      # builds the portal, copies it into Xcode, opens Xcode
```

In Xcode, choose an iPhone simulator at the top and press **Run** (⌘R).
The first build downloads Capacitor's Swift package, which takes a few minutes.

## Which backend the app uses

Set `VITE_API_URL` in `mobile-app/.env`, then run `npm run ios:sync` again:

| Testing on | `VITE_API_URL` |
|---|---|
| iOS Simulator on this Mac | `http://localhost:5000` |
| iPhone on the same Wi-Fi | `http://<your Mac's IP>:5000` |
| Live backend | `https://<your Render backend URL>` |

## Everyday commands

| Command | What it does |
|---|---|
| `npm run ios` | Rebuild the portal, copy it into the iOS project, open Xcode |
| `npm run ios:sync` | Rebuild and copy only (Xcode already open: just press Run) |
| `npm run ios:open` | Open the project in Xcode |
| `npm run ios:login-link` | Sign in on the Simulator using the last emailed link (see below) |

Run `npm run ios:sync` after **any** change in `frontend/`, or the app keeps the old version.

## Signing in while testing

The magic link is **off by default in the app** (`APP_MAGIC_LINK=off` in `mobile-app/.env`):
enter your email, tap **Continue**, and you are signed in straight away, with no email.
The backend must allow this with `ALLOW_DIRECT_LOGIN=true` in `backend/.env` (the local one does).
The live backend does not, so set `APP_MAGIC_LINK=on` before pointing the app at it.
Only the app changes; the website and `frontend/` keep the magic link.

With `APP_MAGIC_LINK=on` the sign-in email's link opens Safari, not the app. On the Simulator:

1. In the app, enter your email and tap **Continue**.
2. Run `npm run ios:login-link` and tap **Open** when iOS asks.

This reads the last link from the local backend, so `backend/.env` needs `ALLOW_DEV_TOKENS=true`.

Run `npm run ios:sync` after changing `APP_MAGIC_LINK`.

## Payments (Stripe)

Stripe Checkout opens inside the app. When Stripe sends the member back to the portal
(`/payment-success?…` or `?payment=cancel`), the app loads that page itself instead of
Safari, so the payment is confirmed with the member's session. This is done in
`ios/App/App/PortalBridge.swift`.

## Running on a real iPhone

1. In Xcode select the **App** target → **Signing & Capabilities** → choose your **Team**.
2. If Xcode reports the bundle ID is taken, change `org.chabadbedford.memberportal`
   there and in `capacitor.config.json` to one your team owns.
3. Set `VITE_API_URL` to your Mac's IP or the live backend, then run `npm run ios:sync`.
4. Connect the iPhone, select it at the top of Xcode and press Run.

## How it fits together

| File | Purpose |
|---|---|
| `vite.config.js` | Builds `../frontend` into `www/`, using `mobile-app/.env`; turns the magic link off when `APP_MAGIC_LINK=off` |
| `src/native-bridge.js` | App-only startup code: opens `chabadbedford://` links (also when the app was closed), keeps the status bar the page's colour, labels table cells for phone cards |
| `src/native-app.css` | App-only styles: native scrolling on every page, tables as stacked cards on phones, a wider sign-in card on iPad |
| `capacitor.config.json` | App ID and name; lets Stripe open in the app; API calls go through native HTTP, so the backend needs no CORS change |
| `ios/App/App/PortalBridge.swift` | Brings Stripe's return trip back into the app; solid status bar background |
| `ios/App/App/Info.plist` | `chabadbedford://` URL scheme; allows `http://` to local addresses for testing |
| `scripts/open-login-link.sh` | The `ios:login-link` helper |

## Before the App Store

- **Sign-in links:** emailed links open Safari. For real members, add Universal Links:
  an `apple-app-site-association` file on the portal domain plus the Associated Domains
  capability. `src/native-bridge.js` already handles `https://` portal links once that is set up.
- **Backend:** point `VITE_API_URL` at the live HTTPS backend, and set `APP_MAGIC_LINK=on`.
- **Signing:** an Apple Developer account, app icon review and App Store listing.
