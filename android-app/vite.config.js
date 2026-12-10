// Builds the existing web portal (chabad-bedford-member-portal/member/frontend) for the Android app.
// The frontend source is used as-is; only this config and src/ are app-specific.
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const nativeBridge = path.resolve(appDir, 'src/native-bridge.js');

// Loads native-bridge.js first thing in the app, without editing frontend/src/main.jsx.
function injectNativeBridge(frontendEntry) {
  return {
    name: 'inject-native-bridge',
    enforce: 'pre',
    transform(code, id) {
      if (path.normalize(id.split('?')[0]) !== frontendEntry) return null;
      return { code: `import ${JSON.stringify(nativeBridge)};\n${code}`, map: null };
    },
  };
}

// Magic link off by default in the app (APP_MAGIC_LINK=off in .env): the login screen's
// "Magic link" switch starts at Off, so tapping Continue signs the member in straight away.
// The switch shows only when the backend allows it (ALLOW_DIRECT_LOGIN=true in backend/.env);
// otherwise the magic link stays on. Only the app build changes; the website starts at On.
function magicLinkOff(loginScreen) {
  const magicLinkLine = 'const [magicLinkOn, setMagicLinkOn] = useState(true);';
  return {
    name: 'app-magic-link-off',
    enforce: 'pre',
    transform(code, id) {
      if (path.normalize(id.split('?')[0]) !== loginScreen) return null;
      if (!code.includes(magicLinkLine)) {
        this.error(`APP_MAGIC_LINK=off: "${magicLinkLine}" not found in Login.jsx. Update magicLinkOff() in vite.config.js.`);
      }
      return { code: code.replace(magicLinkLine, 'const [magicLinkOn, setMagicLinkOn] = useState(false);'), map: null };
    },
  };
}

// Android app v5 design (Figma "06d · Android App v5"). Swaps the portal's screens for the app's
// own views in src/v5/, keeping all of the portal's logic:
//   - components/PortalSidebar.jsx → src/v5/V5BottomNav.jsx (bottom tab bar instead of the sidebar)
//   - Login.jsx and DashboardHome.jsx keep their state, data and handlers; only what they render
//     changes: they return src/v5/V5SignIn.jsx / V5Home.jsx with those values.
// Each swap looks for a line in the portal source and stops the build if it has changed.
function v5Screens(frontendRoot) {
  const v5Dir = path.resolve(appDir, 'src/v5');
  const sidebar = path.resolve(frontendRoot, 'src/components/PortalSidebar.jsx');
  const swaps = {
    [path.resolve(frontendRoot, 'src/components/Login.jsx')]: {
      importLine: `import V5SignIn from ${JSON.stringify(path.join(v5Dir, 'V5SignIn.jsx'))};`,
      anchor: '  return (\n    <div className="chabad-login-layout">',
      insert:
        '  return <V5SignIn {...{ email, setEmail, loading, error, sentTo, setSentTo, devLink, setDevLink, ' +
        'handleSubmit, directLoginAllowed, magicLinkOn, setMagicLinkOn, useMagicLink }} joinPath={ONBOARD_PATH} />;\n',
    },
    [path.resolve(frontendRoot, 'src/components/DashboardHome.jsx')]: {
      importLine: `import V5Home from ${JSON.stringify(path.join(v5Dir, 'V5Home.jsx'))};`,
      anchor: '  if (paymentsDisabled) {',
      insert:
        '  return <V5Home {...{ firstName, user, sfData, paymentsDisabled, onNavigate, membership, payments, ' +
        'schedule, needsSfMembershipPay, acceleratedRenewalDue, canPayNow, isFullPaymentComplete, ' +
        'membershipYearAction, showMembershipRenewal, hideCompletePaymentBox, outstandingAmount, ' +
        'outstandingDisplay, hasOutstandingBalance, pledgeCommitment, handleBecomeMember, ' +
        'handleSfMembershipPay, handlePayMembershipDue, handlePayClick }} />;\n',
    },
  };
  return {
    name: 'app-v5-screens',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || importer.startsWith(v5Dir)) return null;
      if (!/PortalSidebar(\.jsx)?$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved && path.normalize(resolved.id.split('?')[0]) === sidebar) {
        return path.join(v5Dir, 'V5BottomNav.jsx');
      }
      return null;
    },
    transform(code, id) {
      const swap = swaps[path.normalize(id.split('?')[0])];
      if (!swap) return null;
      if (code.split(swap.anchor).length !== 2) {
        this.error(`v5 screens: "${swap.anchor}" not found once in ${id}. Update v5Screens() in vite.config.js.`);
      }
      return { code: `${swap.importLine}\n${code.replace(swap.anchor, swap.insert + swap.anchor)}`, map: null };
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, appDir, '');
  const frontendRoot = path.resolve(appDir, env.FRONTEND_DIR || '../frontend');
  const frontendEntry = path.resolve(frontendRoot, 'src/main.jsx');
  if (!fs.existsSync(frontendEntry)) {
    throw new Error(
      `Portal frontend not found at ${frontendRoot}. Clone chabad-bedford-member-portal next to this repo, ` +
        'or set FRONTEND_DIR in .env, then run npm install in that frontend folder.',
    );
  }
  const magicLink = (env.APP_MAGIC_LINK || 'on').toLowerCase() !== 'off';
  return {
    root: frontendRoot,
    // VITE_API_URL for the app comes from this repo's .env, not frontend/.env.
    envDir: appDir,
    plugins: [
      react(),
      injectNativeBridge(frontendEntry),
      v5Screens(frontendRoot),
      ...(magicLink ? [] : [magicLinkOff(path.resolve(frontendRoot, 'src/components/Login.jsx'))]),
    ],
    resolve: {
      // src/v5 imports the portal's helpers as @portal/…, and uses the portal's React and icons.
      alias: { '@portal': path.resolve(frontendRoot, 'src') },
      dedupe: ['react', 'react-dom', 'lucide-react'],
    },
    build: {
      outDir: path.resolve(appDir, 'www'),
      emptyOutDir: true,
    },
  };
});
