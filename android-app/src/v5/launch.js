// Android app v5 launch animation (see launch.css). Plays once each time the app starts:
// following a sign-in link reloads the page, and that must not replay it.
import './launch.css';
import sky from './assets/launch/sky.svg';
import bloom from './assets/launch/bloom.svg';

const PLAYED_KEY = 'v5_launch_played';
const TOTAL_MS = 4150;
const REDUCED_HOLD_MS = 900;

export function playLaunch() {
  try {
    if (sessionStorage.getItem(PLAYED_KEY)) return;
    sessionStorage.setItem(PLAYED_KEY, '1');
  } catch {
    // storage unavailable: play it
  }

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const stars = Array.from({ length: 12 }, (_, i) =>
    `<i class="v5-launch__star" style="--a:${i * 30}deg;animation-delay:${(i % 3) * 40}ms, 1.05s"></i>`,
  ).join('');

  const el = document.createElement('div');
  el.className = `v5-launch${reduced ? ' v5-launch--reduced' : ''}`;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Chabad of Bedford Member Portal');
  el.innerHTML = `
    <div class="v5-launch__stage">
      <img class="v5-launch__sky" src="${sky}" alt="">
      <img class="v5-launch__bloom" src="${bloom}" alt="">
      <div class="v5-launch__beam"></div>
      ${stars}
      <div class="v5-launch__ripple"></div>
      <svg class="v5-launch__ring" viewBox="0 0 142 142" aria-hidden="true"><circle cx="71" cy="71" r="70.08"/></svg>
      <img class="v5-launch__mark" src="/chabad-bedford-mark-dark.png" alt="">
      <svg class="v5-launch__glint" viewBox="0 0 6 6" aria-hidden="true">
        <path d="M3 0L3.38 2.62L6 3L3.38 3.38L3 6L2.62 3.38L0 3L2.62 2.62Z" fill="#FFEDCC"/>
      </svg>
      <div class="v5-launch__text">
        <div class="v5-launch__clip">
          <span class="v5-launch__word">Chabad</span><span class="v5-launch__word">of</span><span class="v5-launch__word">Bedford</span>
        </div>
        <div class="v5-launch__divider"></div>
        <p class="v5-launch__label">MEMBER PORTAL</p>
      </div>
      <div class="v5-launch__dots"><span></span><span></span><span></span></div>
      ${reduced ? '' : '<div class="v5-launch__iris"></div>'}
    </div>`;

  (document.body || document.documentElement).appendChild(el);

  const remove = () => el.remove();
  if (reduced) {
    window.setTimeout(() => {
      el.classList.add('v5-launch--leaving');
      window.setTimeout(remove, 200);
    }, REDUCED_HOLD_MS);
  } else {
    el.addEventListener('animationend', (event) => {
      if (event.target === el) remove();
    });
    window.setTimeout(remove, TOTAL_MS + 400);
  }
}
