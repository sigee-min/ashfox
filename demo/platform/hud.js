/**
 * Game HUD: a DOM overlay injected into the viewer host. Scoped CSS under `.afx-hud`
 * (hudCss.js, injected once, ref-counted) reuses the site tokens when present.
 *
 * Vitals bottom-left, ability ring bottom-centre, wave/objective top-centre, crosshair
 * centre, damage vignette, kill feed top-right, toasts, and centred menu cards. Only menus
 * take pointer events; they trap focus and handle arrows and Esc (pause -> resume).
 * Named slots (`hud.slot(name)`) host widgets (widgets.js); menu cards live in hudMenu.js.
 */

import { retainStyle, releaseStyle } from './hudCss.js';
import { createMenus, clamp01, num, fmtTime } from './hudMenu.js';

export const SLOTS = Object.freeze([
  'top',
  'topLeft',
  'topRight',
  'left',
  'right',
  'bottom',
  'bottomLeft',
  'bottomCenter',
  'center',
  'world',
  'modal',
]);

// key|en|ko — generic HUD chrome; titles and all game copy come from the def `strings`.
const STRING_TABLE = `
start|Start|시작
resume|Resume|계속하기
restart|Restart|다시 시작
playAgain|Play again|다시 하기
quit|Quit|나가기
loading|Loading…|불러오는 중…
paused|Paused|일시정지
victory|Victory|승리
defeat|Defeat|패배
victoryEyebrow|The line held|방어선을 지켜냈습니다
defeatEyebrow|The gate has fallen|성문이 함락되었습니다
wave|Wave|웨이브
enemies|Enemies|적
allies|Allies|아군
hp|Health|체력
stamina|Stamina|기력
ability|Ability|능력
you|You|나
spectating|Spectating|관전 중
controls|Controls|조작
ctlMove|Move|이동
ctlLook|Look|시점
ctlAttack|Attack|공격
ctlDodge|Dodge|구르기
ctlSprint|Sprint|달리기
ctlAbility|Ability|능력
ctlPause|Pause|일시정지
kills|Kills|처치
combo|Combo|연타
damageDealt|Damage dealt|가한 피해
damageTaken|Damage taken|받은 피해
time|Time|시간
wallsLost|Walls lost|잃은 방벽
`;
const DEFAULT_STRINGS = { en: {}, ko: {} };
for (const line of STRING_TABLE.trim().split('\n')) {
  const [key, en, ko] = line.split('|');
  DEFAULT_STRINGS.en[key] = en;
  DEFAULT_STRINGS.ko[key] = ko;
}

const RING_R = 26;
const RING_C = 2 * Math.PI * RING_R;
const FEED_MAX = 5;
const FEED_LIFE = 5200;
const TOAST_MAX = 3;

const ABILITY_ICON =
  '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4M5.3 5.3l2.8 2.8M15.9 15.9l2.8 2.8M18.7 5.3l-2.8 2.8M8.1 15.9l-2.8 2.8"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/></svg>';
const FEED_ICON =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1 11 9 3M7 1h4v4M2.5 7.5l2 2" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg>';

/** Accepts `{en:{..},ko:{..}}` or a flat table; falls back to built-in defaults. */
export const resolveHudStrings = (strings, lang = 'en') => {
  const code = DEFAULT_STRINGS[lang] ? lang : 'en';
  const out = { ...DEFAULT_STRINGS.en, ...DEFAULT_STRINGS[code] };
  if (!strings || typeof strings !== 'object') return out;
  const nested = typeof strings.en === 'object' || typeof strings[lang] === 'object';
  if (!nested) return { ...out, ...strings };
  return { ...out, ...(strings.en || {}), ...(strings[lang] || {}) };
};

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const noop = () => {};
const NULL_KEYS = [
  'update',
  'focusMenu',
  'toast',
  'hitMarker',
  'damageFlash',
  'kill',
  'showMenu',
  'dispose',
  'registerMenu',
];
/** Same API with no DOM, for headless runs. */
const createNullHud = () => ({
  ...Object.fromEntries(NULL_KEYS.map((k) => [k, noop])),
  root: null,
  menu: null,
  onAction: () => noop,
  slot: () => null,
  setModal: noop,
  setStrings: noop,
  setVisible: noop,
});
export const createHud = ({ host, strings, lang = 'en', reducedMotion } = {}) => {
  const doc = host?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!host || !doc) return createNullHud();
  const win = doc.defaultView;
  const rm =
    reducedMotion ?? Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  let S = resolveHudStrings(strings, lang);
  retainStyle(doc);

  const labels = []; // [node, stringKey] pairs re-translated by setStrings
  const el = (tag, cls, parent, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent?.appendChild(node);
    return node;
  };
  const label = (tag, cls, parent, key) => {
    const node = el(tag, cls, parent, S[key]);
    labels.push([node, key]);
    return node;
  };

  const restorePosition = host.style.position;
  if (win && win.getComputedStyle(host).position === 'static') host.style.position = 'relative';

  const root = el('div', `afx-hud${rm ? ' is-rm' : ''}`, null);
  const play = el('div', 'afx-play', root);
  play.setAttribute('aria-hidden', 'true');
  const vig = el('div', 'afx-vig', play);
  const flash = el('div', 'afx-flash', play);

  const top = el('div', 'afx-top', play);
  const banner = el('div', 'afx-banner afx-glass', top);
  const waveBox = el('div', 'afx-wave', banner);
  label('small', '', waveBox, 'wave');
  const waveNum = el('b', '', waveBox, '–');
  const waveOf = el('span', '', waveBox, '');
  const counts = el('div', 'afx-counts', banner);
  const makeCount = (cls, key) => {
    const box = el('div', `afx-count ${cls}`, counts);
    el('i', '', box);
    const n = el('b', '', box, '0');
    label('span', 'afx-lbl', box, key);
    return n;
  };
  const enemyNum = makeCount('enemy', 'enemies');
  const allyNum = makeCount('ally', 'allies');
  const timeEl = el('div', 'afx-time', banner, '');
  const objEl = el('div', 'afx-obj', top, '');
  const slots = {};
  const makeSlot = (name, parent) => (slots[name] = el('div', `afx-slot afx-s-${name}`, parent));
  makeSlot('top', top);
  const toasts = el('div', 'afx-toasts', top);
  const live = el('div', 'afx-sr', root);
  live.setAttribute('aria-live', 'polite');

  const topRight = el('div', 'afx-tr', play);
  const feed = el('ol', 'afx-feed', topRight);
  makeSlot('topRight', topRight);
  for (const name of ['topLeft', 'left', 'right', 'center', 'bottom', 'world'])
    makeSlot(name, play);
  const cross = el('div', 'afx-cross', play);
  el('i', 'afx-dot', cross);
  const hit = el('div', 'afx-hit', cross);
  for (let i = 0; i < 4; i += 1) el('i', '', hit);

  const bottomLeft = el('div', 'afx-bl', play);
  makeSlot('bottomLeft', bottomLeft);
  const vitals = el('div', 'afx-vitals afx-glass', bottomLeft);
  const makeBar = (cls, key, thin) => {
    const wrap = el('div', cls, vitals);
    const row = el('div', 'afx-row', wrap);
    label('span', 'afx-lbl', row, key);
    const val = el('b', '', row, '');
    const bar = el('div', `afx-bar${thin ? ' thin' : ''}`, wrap);
    const ghost = el('i', 'afx-ghost', bar);
    const fill = el('i', 'afx-fill', bar);
    return { wrap, val, ghost, fill, ratio: 1, ghostRatio: 1, hold: 0 };
  };
  const hpBar = makeBar('afx-hpb', 'hp', false);
  const staBar = makeBar('afx-sta', 'stamina', true);

  const bottomCenter = el('div', 'afx-bc', play);
  makeSlot('bottomCenter', bottomCenter);
  const ab = el('div', 'afx-ab is-ready', bottomCenter);
  const orb = el('div', 'afx-orb afx-glass', ab);
  orb.innerHTML = `<svg class="ring" viewBox="0 0 64 64" aria-hidden="true"><circle class="trk" cx="32" cy="32" r="${RING_R}"/><circle class="arc" cx="32" cy="32" r="${RING_R}" stroke-dasharray="${RING_C.toFixed(2)}" stroke-dashoffset="0"/></svg>${ABILITY_ICON}`;
  const arc = orb.querySelector?.('.arc') ?? null;
  const cdEl = el('span', 'cd', orb, '');
  const abLbl = el('div', 'afx-lbl', ab);
  el('span', 'afx-key', abLbl, 'F');
  label('span', '', abLbl, 'ability');

  const combo = el('div', 'afx-combo', play);
  label('div', 'afx-spec afx-glass afx-lbl', play, 'spectating');

  makeSlot('modal', root);
  const layer = el('div', 'afx-layer', root);
  layer.hidden = true;
  layer.dataset.hudInteractive = '';
  host.appendChild(root);

  const listeners = new Set();
  const timers = new Set();
  const last = {};
  let menuKind = null;
  let lastTick = nowMs();
  let abilityReady = true;
  let lastCombo = 0;
  let disposed = false;

  const later = (fn, ms) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
  };
  const fadeOut = (node, ms, outMs) =>
    later(() => {
      node.classList.add('is-out');
      later(() => node.remove(), outMs);
    }, ms);
  const setText = (key, node, text) => {
    const value = String(text);
    if (last[key] === value) return;
    last[key] = value;
    node.textContent = value;
  };
  const pulse = (node, cls, ms) => {
    node.classList.remove(cls);
    void node.offsetWidth;
    node.classList.add(cls);
    later(() => node.classList.remove(cls), ms);
  };
  const emit = (action) => {
    for (const fn of listeners) {
      try {
        fn(action, menuKind);
      } catch (err) {
        console.error('[hud] action listener failed', err);
      }
    }
  };

  const drawBar = (bar, value, max, dt, key) => {
    const r = clamp01(num(value) / Math.max(1e-6, num(max, 1)));
    if (r < bar.ratio - 1e-4) bar.hold = 0.45;
    bar.ratio = r;
    if (r >= bar.ghostRatio) bar.ghostRatio = r;
    else if ((bar.hold -= dt) <= 0) bar.ghostRatio = Math.max(r, bar.ghostRatio - dt * 0.9);
    bar.fill.style.transform = `scaleX(${r.toFixed(4)})`;
    bar.ghost.style.transform = `scaleX(${bar.ghostRatio.toFixed(4)})`;
    setText(key, bar.val, `${Math.ceil(num(value))}`);
    return r;
  };

  const update = (view = {}) => {
    if (disposed) return;
    const t = nowMs();
    const dt = Math.min(0.1, (t - lastTick) / 1000);
    lastTick = t;
    const hpR = drawBar(hpBar, view.hp, view.hpMax, dt, 'hp');
    hpBar.wrap.classList.toggle('is-low', hpR < 0.3);
    const lowVig = hpR < 0.35 && num(view.hpMax) > 0 ? (1 - hpR / 0.35) * 0.85 : 0;
    const vigText = lowVig.toFixed(2);
    if (last.vig !== vigText) vig.style.opacity = last.vig = vigText;
    const staR = drawBar(staBar, view.stamina, view.staminaMax ?? 100, dt, 'sta');
    staBar.wrap.classList.toggle('is-low', staR < 0.25);

    const cdMax = Math.max(1e-6, num(view.abilityCdMax, 1));
    const cd = Math.max(0, num(view.abilityCd));
    arc?.setAttribute('stroke-dashoffset', (RING_C * clamp01(cd / cdMax)).toFixed(2));
    const ready = cd <= 0.001;
    setText('cd', cdEl, ready ? '' : Math.ceil(cd));
    if (ready !== abilityReady) {
      ab.classList.toggle('is-ready', ready);
      if (ready) pulse(ab, 'is-pop', 520);
      abilityReady = ready;
    }

    const waves = num(view.waves);
    setText('wave', waveNum, view.wave ? num(view.wave) : '–');
    setText('waves', waveOf, waves ? `/ ${waves}` : '');
    setText('enemies', enemyNum, Math.max(0, Math.round(num(view.enemies))));
    setText('allies', allyNum, Math.max(0, Math.round(num(view.allies))));
    setText('obj', objEl, view.objective ?? '');
    setText('time', timeEl, Number.isFinite(view.time) ? fmtTime(view.time) : '');

    const c = Math.round(num(view.combo));
    if (c !== lastCombo) {
      combo.classList.toggle('is-on', c > 1);
      if (c > 1) {
        // A game string with `{n}` is a full template; otherwise `×N` plus the label.
        const tpl = String(S.combo ?? '');
        const full = tpl.includes('{n}');
        combo.textContent = full ? tpl.replace('{n}', String(c)) : `×${c}`;
        if (!full) el('small', '', combo, tpl);
        if (c > lastCombo) pulse(combo, 'is-bump', 320);
      }
      lastCombo = c;
    }
    root.classList.toggle('is-spec', Boolean(view.spectating));
  };

  const animate = (node, frames, opts) => {
    if (typeof node.animate === 'function') return node.animate(frames, opts);
    node.style.opacity = '0';
    return null;
  };

  const hitMarker = ({ kill = false } = {}) => {
    if (disposed) return;
    hit.classList.toggle('is-kill', Boolean(kill));
    const s = rm ? 1 : kill ? 1.35 : 1.15;
    const frames = [
      { opacity: 1, transform: `scale(${s})` },
      { opacity: 1, offset: 0.3 },
    ];
    animate(hit, [...frames, { opacity: 0 }], { duration: kill ? 420 : 260, easing: 'ease-out' });
  };

  const damageFlash = (amount = 0.3) => {
    if (disposed) return;
    const a = Math.min(0.95, 0.3 + clamp01(num(amount)) * 0.65);
    animate(flash, [{ opacity: a }, { opacity: 0 }], {
      duration: rm ? 260 : 520,
      easing: 'cubic-bezier(.2,.7,.3,1)',
    });
  };

  const toast = (text, ms = 2600, { tone } = {}) => {
    if (disposed || !text) return;
    while (toasts.children.length >= TOAST_MAX) toasts.firstChild.remove();
    const node = el('div', 'afx-toast afx-glass', toasts, text);
    if (tone) node.dataset.tone = tone;
    live.textContent = String(text);
    fadeOut(node, Math.max(600, ms), 320);
  };

  /** Kill feed entry: a string, or `{ killer, victim, tone: 'player'|'ally'|'enemy' }`. */
  const kill = (entry) => {
    if (disposed || !entry) return;
    while (feed.children.length >= FEED_MAX) feed.lastChild.remove();
    const li = doc.createElement('li');
    li.className = 'afx-glass';
    if (typeof entry === 'string') li.textContent = entry;
    else {
      const tone = entry.tone || (entry.killer === S.you ? 'player' : 'ally');
      el('span', `k-${tone}`, li, entry.killer ?? '');
      li.insertAdjacentHTML('beforeend', FEED_ICON);
      el('span', entry.victimTone ? `k-${entry.victimTone}` : 'k-enemy', li, entry.victim ?? '');
    }
    feed.prepend(li);
    fadeOut(li, FEED_LIFE, 420);
  };

  const menus = createMenus({ doc, layer, getS: () => S, emit });

  const focusables = () => [...layer.querySelectorAll('button:not([disabled])')];

  /** Moves menu focus `step` buttons forward (wraps); keyboard arrows and the gamepad d-pad. */
  const focusMenu = (step) => {
    const items = focusables();
    if (!menuKind || !step || !items.length) return false;
    const i = items.indexOf(doc.activeElement);
    const from = i < 0 ? (step > 0 ? -1 : 0) : i;
    items[(from + step + items.length) % items.length].focus({ preventScroll: true });
    return true;
  };

  const onMenuKey = (e) => {
    if (!menuKind) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (menuKind === 'pause') emit('resume');
      return;
    }
    const down = e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey);
    const step = down ? 1 : e.key === 'ArrowUp' || e.key === 'Tab' ? -1 : 0;
    if (!focusMenu(step)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  layer.addEventListener('keydown', onMenuKey);

  const showMenu = (kind = null, data = {}) => {
    if (disposed) return;
    const same = kind && kind === menuKind;
    const hadFocus =
      same && layer.contains(doc.activeElement) ? doc.activeElement.dataset.action : null;
    menuKind = kind || null;
    root.classList.toggle('is-menu', Boolean(menuKind));
    if (!menuKind) {
      if (layer.contains(doc.activeElement)) doc.activeElement.blur();
      layer.hidden = true;
      layer.textContent = '';
      return;
    }
    menus.render(menuKind, data || {});
    layer.hidden = false;
    if (same) layer.querySelector('.afx-card').style.animation = 'none';
    const items = focusables();
    const target = items.find((b) => b.dataset.action === hadFocus) || items[0];
    target?.focus({ preventScroll: true });
    if (!target) {
      const card = layer.querySelector('.afx-card');
      card?.setAttribute('tabindex', '-1');
      card?.focus({ preventScroll: true });
    }
  };

  return {
    root,
    update,
    toast,
    hitMarker,
    damageFlash,
    kill,
    showMenu,
    focusMenu,
    get menu() {
      return menuKind;
    },
    /** Widget container for a named slot (see SLOTS), or null. */
    slot: (name) => slots[name] ?? null,
    /** Registers a menu kind (or a renderer an end menu selects with `data.kind`). */
    registerMenu: (kind, spec) => menus.registerMenu(kind, spec),
    /** Marks a modal widget as open (backdrop on, gameplay chrome stays). */
    setModal(on) {
      root.classList.toggle('is-modal', Boolean(on));
    },
    onAction(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setStrings(next, nextLang = lang) {
      S = resolveHudStrings(next, nextLang);
      for (const [node, key] of labels) node.textContent = S[key];
    },
    setVisible(on) {
      root.style.display = on ? '' : 'none';
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const id of timers) clearTimeout(id);
      timers.clear();
      listeners.clear();
      layer.removeEventListener('keydown', onMenuKey);
      root.remove();
      host.style.position = restorePosition;
      releaseStyle();
    },
  };
};

export { createNullHud, DEFAULT_STRINGS as HUD_STRINGS };
