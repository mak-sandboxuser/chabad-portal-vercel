// App-only startup code, loaded before the portal (see vite.config.js).
import { App } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import './native-app.css';
import './v5/v5.css';
import { playLaunch } from './v5/launch.js';

// Native side: android/app/src/main/java/org/chabadbedford/memberportal/PortalLinksPlugin.java
// (the iOS app in the portal repo has the same plugin in PortalBridge.swift).
const PortalLinks = registerPlugin('PortalLinks');

const APP_URL_SCHEME = 'chabadbedford:';

/**
 * Portal path for a link handed to the app, or null.
 *   chabadbedford://verify-login?token=…        → /verify-login?token=…
 *   https://<portal>/verify-login?token=…        → /verify-login?token=… (universal links, later)
 */
export function toPortalPath(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol === APP_URL_SCHEME) {
    const path = `/${url.host}${url.pathname}`.replace(/\/{2,}/g, '/');
    return `${path === '/' ? '/' : path.replace(/\/$/, '')}${url.search}`;
  }
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    return `${url.pathname || '/'}${url.search}`;
  }
  return null;
}

/** First solid background colour behind the top of the screen, as { red, green, blue }. */
function topBackgroundColor() {
  let el = document.elementFromPoint(window.innerWidth / 2, 1);
  while (el) {
    const match = getComputedStyle(el).backgroundColor.match(/rgba?\(([^)]+)\)/);
    if (match) {
      const [red, green, blue, alpha = 1] = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      if (alpha > 0.9) return { red, green, blue };
    }
    el = el.parentElement;
  }
  return null;
}

/** Keeps the native status-bar strip the same colour as the page (light / dark theme). */
function followPageBackground() {
  let lastColor = '';
  let timer = null;
  const sync = () => {
    timer = null;
    const color = topBackgroundColor();
    const key = color && `${color.red},${color.green},${color.blue}`;
    if (!key || key === lastColor) return;
    lastColor = key;
    PortalLinks.setPageBackground(color).catch(() => {});
  };
  const schedule = () => {
    if (!timer) timer = setTimeout(sync, 150);
  };
  // Theme switches change a class; new screens change the page content.
  new MutationObserver(schedule).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class'],
    childList: true,
    subtree: true,
  });
  // The portal fades its background between themes; read the colour again once a fade ends.
  document.addEventListener('transitionend', schedule, true);
  window.addEventListener('load', schedule);
  schedule();
}

/**
 * On phones native-app.css shows table rows as cards; each cell needs its column
 * title (data-label) to show beside the value. Re-run whenever the portal redraws.
 */
function labelTableCells() {
  const label = () => {
    document.querySelectorAll('table.members-table, table.crm-table').forEach((table) => {
      const titles = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
      if (!titles.length) return;
      table.querySelectorAll('tbody tr').forEach((row) => {
        let column = 0;
        [...row.children].forEach((cell) => {
          const title = titles[column];
          if (cell.tagName === 'TD' && !cell.hasAttribute('colspan') && title && cell.dataset.label !== title) {
            cell.dataset.label = title;
          }
          column += Number(cell.getAttribute('colspan')) || 1;
        });
      });
    });
  };
  let timer = null;
  new MutationObserver(() => {
    if (!timer) timer = setTimeout(() => { timer = null; label(); }, 100);
  }).observe(document.documentElement, { childList: true, subtree: true });
  label();
}

/**
 * Same cookie handling as the iOS app, so both apps behave alike.
 * The app's pages load from capacitor://localhost, which iOS does not treat as https:
 * cookies set there are dropped (the production build also marks them Secure). The portal
 * keeps its onboarding draft in a cookie (frontend/src/onboard/utils/onboardingCookies.js),
 * so it was lost on the way to Contribution Schedule and Pay Membership fell back to
 * $1800 (Senior price) → $1350 instead of the member's own amount.
 * In the app, document.cookie is kept in localStorage instead. Cookies were never sent to
 * the backend from here (different origin), so nothing else changes.
 */
function keepCookiesInLocalStorage() {
  const JAR_KEY = 'native_cookie_jar';
  const readJar = () => {
    try {
      return JSON.parse(localStorage.getItem(JAR_KEY) || '{}') || {};
    } catch {
      return {};
    }
  };
  const writeJar = (jar) => {
    try {
      localStorage.setItem(JAR_KEY, JSON.stringify(jar));
    } catch {
      // storage full / unavailable: cookie not saved, same as before
    }
  };
  const liveEntries = () => {
    const jar = readJar();
    const now = Date.now();
    let changed = false;
    Object.keys(jar).forEach((name) => {
      if (jar[name].expires && jar[name].expires <= now) {
        delete jar[name];
        changed = true;
      }
    });
    if (changed) writeJar(jar);
    return jar;
  };

  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get() {
      const jar = liveEntries();
      return Object.keys(jar).map((name) => `${name}=${jar[name].value}`).join('; ');
    },
    set(raw) {
      const [pair, ...attrs] = String(raw).split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) return;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let expires = 0;
      attrs.forEach((attr) => {
        const [key, ...rest] = attr.split('=');
        const val = rest.join('=').trim();
        const k = key.trim().toLowerCase();
        if (k === 'max-age' && val !== '') expires = Date.now() + Number(val) * 1000;
        if (k === 'expires' && val && !expires) expires = new Date(val).getTime() || 0;
      });
      const jar = readJar();
      if (expires && expires <= Date.now()) {
        delete jar[name];
      } else {
        jar[name] = { value, expires };
      }
      writeJar(jar);
    },
  });
}

if (Capacitor.isNativePlatform()) {
  // v5 launch animation (once per app start), over the portal while it loads.
  playLaunch();
  keepCookiesInLocalStorage();

  // Turns on the app-only styles in native-app.css.
  document.documentElement.classList.add('native-app', `native-${Capacitor.getPlatform()}`);

  // Sign-in links and other portal links opened with the app's URL scheme.
  // Each link is followed once: following it reloads the page, which runs this again.
  const HANDLED_LINK_KEY = 'native_handled_app_link';
  const openAppLink = (url) => {
    const path = toPortalPath(url || '');
    if (!path) return;
    try {
      if (sessionStorage.getItem(HANDLED_LINK_KEY) === url) return;
      sessionStorage.setItem(HANDLED_LINK_KEY, url);
    } catch {
      // storage unavailable: still follow the link
    }
    window.location.assign(path);
  };
  // App already open when the link is tapped.
  App.addListener('appUrlOpen', ({ url }) => openAppLink(url));
  // App was closed: the system starts it with the link.
  App.getLaunchUrl()
    .then((launch) => openAppLink(launch?.url))
    .catch(() => {});

  // Android back button: back one page; on the first page, leave the app like other Android apps.
  App.addListener('backButton', ({ canGoBack }) => {
    if (canGoBack) window.history.back();
    else App.exitApp();
  });

  followPageBackground();
  labelTableCells();
}
