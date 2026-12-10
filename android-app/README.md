# Chabad Bedford – Android app

The member portal as an Android app, built with [Capacitor 7](https://capacitorjs.com/docs).
It is the Android twin of the iOS app in `chabad-bedford-member-portal/member/mobile-app`.

The app runs the **same web portal** from `chabad-bedford-member-portal/member/frontend`
inside a native Android shell. That code is not copied or changed: every
`npm run android:sync` rebuilds the app from the current portal code.

## What you need

- **Android Studio** (Ladybug or later). It includes the Android SDK, an emulator and JDK 21.
- **Node 20** or later
- The portal repo cloned **next to this one**:

  ```
  GitHub/
    chabad-bedford-member-portal/member/frontend   ← web code the app builds
    android-mobile-app/                            ← this repo
  ```

  If it lives elsewhere, set `FRONTEND_DIR` in `.env`.
- The backend running (locally on port 5000, or the live one)

Gradle needs JDK 21. From a terminal, point it at Android Studio's copy:

```sh
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
```

## First-time setup

```sh
cd ../frontend && npm install   # the app builds this code
cd -  && npm install
cp .env.example .env               # check VITE_API_URL (see below)
npm run android                    # builds the portal, copies it into Android, opens Android Studio
```

In Android Studio, pick an emulator or a connected phone at the top and press **Run** (▶).

## Which backend the app uses

Set `VITE_API_URL` in `.env`, then run `npm run android:sync` again:

| Testing on | `VITE_API_URL` |
|---|---|
| Android Emulator on this Mac | `http://10.0.2.2:5000` (the emulator's name for the Mac) |
| Phone on the same Wi-Fi | `http://<your Mac's IP>:5000` |
| Live backend | `https://<your Render backend URL>` |

Debug builds may use `http://`. Release builds (Firebase, Play Store) allow **https only**.

## Everyday commands

| Command | What it does |
|---|---|
| `npm run android` | Rebuild the portal, copy it into the Android project, open Android Studio |
| `npm run android:sync` | Rebuild and copy only (Android Studio already open: just press Run) |
| `npm run android:run` | Rebuild and run on an emulator or phone from the terminal |
| `npm run android:apk` | Build a debug APK: `android/app/build/outputs/apk/debug/app-debug.apk` |
| `npm run android:release` | Signed release APK + AAB (needs release signing, below) |
| `npm run android:distribute` | Release APK to testers through Firebase App Distribution |
| `npm run android:distribute:debug` | Debug APK to testers (no release key needed; signed with this Mac's debug key) |
| `npm run android:login-link` | Sign in on the emulator using the last emailed link (magic link on) |

Run `npm run android:sync` after **any** change in the portal's `frontend/`, or the app keeps the old version.

## Signing in while testing

The magic link is **off by default in the app** (`APP_MAGIC_LINK=off` in `.env`): the login screen's
**Magic link** switch starts at Off: enter your email, tap **Continue**, and you are signed in
straight away, with no email. Flip the switch to On to get the emailed link instead.
The switch shows only when the backend allows direct login (`ALLOW_DIRECT_LOGIN=true` in
`backend/.env`; the local one does). Against a backend that does not (the live one), the switch is
hidden and the magic link is always on. `APP_MAGIC_LINK=on` makes the switch start at On.

### Sign-in links open the app (Android App Links)

The emailed link `https://<portal>/verify-login?token=…` opens the app when it is installed, and the
website otherwise. Only `/verify-login` is claimed; other portal links still open in the browser.

- `android/app/src/main/AndroidManifest.xml`: `autoVerify` intent filter for the portal domain.
- `frontend/public/.well-known/assetlinks.json` (portal repo): lists the SHA-256 of every key the
  app is signed with. Now: this Mac's debug key. Add the release key and, on the Play Store, the
  Play App Signing key (Play Console → App integrity). Get a key's SHA-256 with
  `keytool -list -v -keystore <file> -alias <alias>`.
- The domain in the manifest must be the one the backend puts in the email (`FRONTEND_URL`), and
  `assetlinks.json` must be live there.

Check on a phone: `adb shell pm get-app-links org.chabadbedford.memberportal` shows the domain as
`verified`. Force a re-check: `adb shell pm verify-app-links --re-verify org.chabadbedford.memberportal`.

Local backend (link points at `localhost`, so it cannot open the app): on the emulator, enter your
email in the app, then run `npm run android:login-link`. This reads the last link from the local
backend, so `backend/.env` needs `ALLOW_DEV_TOKENS=true`.

## App design (v5)

The app follows Figma **Chabad of Bedford → 06d · Android App v5 (Signature Motion)**. The portal's
code still runs underneath; `vite.config.js` swaps in the app's own views from `src/v5/` at build
time, so the website is unchanged:

| Portal file | In the app |
|---|---|
| `components/PortalSidebar.jsx` | `src/v5/V5BottomNav.jsx`: bottom navigation bar (Home, Membership, Household, Payments, Profile) |
| `components/Login.jsx` | Same sign-in logic; renders `src/v5/V5SignIn.jsx` (Sign In, Check Email) |
| `components/DashboardHome.jsx` | Same balance and payment rules; renders `src/v5/V5Home.jsx` |

`src/v5/v5.css` holds the Figma tokens and screen styles (app-only, under `html.native-app`).
If someone edits those portal files so the line a swap looks for is gone, the build stops with a
message naming `v5Screens()` in `vite.config.js`.

## Testing checklist

On the emulator (`npm run android:run`) or a phone with a debug APK:

1. **Launch**: Chabad icon on the home screen; the login screen loads without a blank page.
2. **Sign in**: email → **Continue** → dashboard (magic link off).
3. **Status bar**: clock and battery readable, not over page content; the strip matches the page colour.
4. **Scrolling and keyboard**: long pages scroll; the keyboard does not cover the field you type in.
5. **Back button**: goes back one screen; on the first screen it closes the app.
6. **Tables on a phone**: members / CRM tables show as cards.
7. **Join / onboarding**: the membership amount carries through to Contribution Schedule and Pay Membership.
8. **Stripe**: pay with test card `4242 4242 4242 4242`, any future date, any CVC. The app returns to
   the payment-success page *inside the app* and the payment is confirmed.
9. **Deep link**: `adb shell am start -a android.intent.action.VIEW -d "chabadbedford://dashboard"` opens the app there.
10. **Rotation and dark mode**: no broken layout.

Install a built APK on a USB phone (Developer options → USB debugging on):
`adb install -r android/app/build/outputs/apk/debug/app-debug.apk`

## Release signing

Release builds (Firebase App Distribution and Play Store) must be signed. One time:

```sh
keytool -genkeypair -v -keystore android/chabad-release.jks -alias chabad \
  -keyalg RSA -keysize 2048 -validity 10000
```

Then create `android/keystore.properties`:

```properties
storeFile=chabad-release.jks
storePassword=<the password you chose>
keyAlias=chabad
keyPassword=<the password you chose>
```

Both files are in `.gitignore`. **Back them up somewhere safe** (a password manager). If the key is
lost, installed copies cannot be updated by new builds.

## Firebase App Distribution (sending test builds to testers)

Firebase emails testers a link to install each new build. They need no Play Store account.

What you need in Firebase (one time):

1. A Firebase project: [console.firebase.google.com](https://console.firebase.google.com) → **Add project**.
   Google Analytics is optional.
2. An Android app in that project: **Add app → Android**, package name
   **`org.chabadbedford.memberportal`** (must match exactly). You can skip downloading
   `google-services.json`; App Distribution does not need it.
3. Copy the **App ID** (Project settings → Your apps, looks like `1:1234567890:android:abc123…`)
   into `.env` as `FIREBASE_APP_ID`.
4. **App Distribution → Testers & groups**: create a group with the alias `testers` and add
   tester emails. Use another alias by changing `FIREBASE_TESTER_GROUPS` in `.env`.
5. On this Mac: `firebase login` (the Firebase CLI is already installed: `npm i -g firebase-tools` elsewhere).

Each test build:

1. In `.env`: `VITE_API_URL=https://<live backend>`. Testers' phones cannot reach your Mac.
   With the magic link off, the live backend needs `ALLOW_DIRECT_LOGIN=true`, or set `APP_MAGIC_LINK=on`.
2. Raise `versionCode` (and `versionName` if you like) in `android/app/build.gradle`.
3. `npm run android:distribute -- "What changed"`

Testers get an email, accept the invite once, install the Firebase App Tester app when asked,
and allow "install unknown apps" for it.

From CI, use a service account instead of `firebase login`: set `GOOGLE_APPLICATION_CREDENTIALS`
to its JSON key (role **Firebase App Distribution Admin**).

## Before the Play Store

- **Backend**: `VITE_API_URL` = live https backend, `APP_MAGIC_LINK=on`.
- **Sign-in links**: emailed links open Chrome. For members, add Android App Links: a
  `/.well-known/assetlinks.json` on the portal domain with the release key's SHA-256, and an
  `autoVerify` intent filter for that domain. `src/native-bridge.js` already handles `https://` portal links.
- **Google Play Console** account ($25 once), app listing, privacy policy, Data safety form.
- Upload `android/app/build/outputs/bundle/release/app-release.aab` (`npm run android:release`).
  Enrol in Play App Signing when asked.

## How it fits together

| File | Purpose |
|---|---|
| `vite.config.js` | Builds the portal `frontend/` into `www/`, using this repo's `.env`; turns the magic link off when `APP_MAGIC_LINK=off` |
| `src/native-bridge.js` | App-only startup code: `chabadbedford://` links (also when the app was closed), back button, status bar colour, table cell labels, cookies kept in localStorage |
| `src/native-app.css` | App-only styles: native scrolling, tables as cards on phones, wider sign-in card on tablets |
| `capacitor.config.json` | App ID and name; lets Stripe open in the app; API calls use native HTTP, so the backend needs no CORS change |
| `android/app/src/main/java/…/MainActivity.java` | Keeps the page inside the status bar, navigation bar and keyboard; paints the bars the page's colour |
| `android/app/src/main/java/…/PortalLinksPlugin.java` | Brings Stripe's return trip back into the app; receives the page colour |
| `android/app/src/main/AndroidManifest.xml` | `chabadbedford://` link scheme |
| `android/app/src/{main,debug}/res/xml/network_security_config.xml` | https only in release; `http://` allowed in debug for a local backend |
| `assets/icon-only.png` | App icon source (`npx capacitor-assets generate --android` regenerates icons) |
| `scripts/` | `android:login-link` and `android:distribute` helpers |
