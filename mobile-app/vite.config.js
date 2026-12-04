// Builds the existing web portal (../frontend) for the iOS app.
// The frontend source is used as-is; only this config and src/native-bridge.js are app-specific.
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(appDir, '../frontend');
const frontendEntry = path.resolve(frontendRoot, 'src/main.jsx');
const nativeBridge = path.resolve(appDir, 'src/native-bridge.js');
const loginScreen = path.resolve(frontendRoot, 'src/components/Login.jsx');

// Loads native-bridge.js first thing in the app, without editing frontend/src/main.jsx.
function injectNativeBridge() {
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
function magicLinkOff() {
  const magicLinkLine = 'const [magicLinkOn, setMagicLinkOn] = useState(true);';
  return {
    name: 'app-magic-link-off',
    enforce: 'pre',
    transform(code, id) {
      if (path.normalize(id.split('?')[0]) !== loginScreen) return null;
      if (!code.includes(magicLinkLine)) {
        this.error(`APP_MAGIC_LINK=off: "${magicLinkLine}" not found in Login.jsx. Update magicLinkOff() in mobile-app/vite.config.js.`);
      }
      return { code: code.replace(magicLinkLine, 'const [magicLinkOn, setMagicLinkOn] = useState(false);'), map: null };
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, appDir, '');
  const magicLink = (env.APP_MAGIC_LINK || 'on').toLowerCase() !== 'off';
  return {
    root: frontendRoot,
    // VITE_API_URL for the app comes from mobile-app/.env, not frontend/.env.
    envDir: appDir,
    plugins: [react(), injectNativeBridge(), ...(magicLink ? [] : [magicLinkOff()])],
    build: {
      outDir: path.resolve(appDir, 'www'),
      emptyOutDir: true,
    },
  };
});
