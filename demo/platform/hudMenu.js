/**
 * HUD menu cards: the session menus (start, pause, victory, defeat) plus menus a game
 * registers by kind (`registerMenu('summary', { render, buttons })`). A session end menu
 * renders through a registered kind when its data carries `kind` (e.g. `'summary'`); the
 * card keeps the session kind so the session flow is unchanged.
 */

import { createUikit } from './uikit.js';

export const CONTROLS = [
  ['W A S D', 'ctlMove'],
  ['Mouse', 'ctlLook'],
  ['LMB', 'ctlAttack'],
  ['Space', 'ctlDodge'],
  ['Shift', 'ctlSprint'],
  ['F', 'ctlAbility'],
  ['Esc', 'ctlPause'],
];
const STAT_KEYS = ['kills', 'damageDealt', 'damageTaken', 'time', 'wallsLost'];

// Per session menu kind: [eyebrow key, title key].
export const MENU_COPY = {
  start: ['eyebrow', 'title'],
  pause: ['title', 'paused'],
  victory: ['victoryEyebrow', 'victory'],
  defeat: ['defeatEyebrow', 'defeat'],
};

export const clamp01 = (v) => (v > 1 ? 1 : v > 0 ? v : 0);
export const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
export const fmtTime = (s) => {
  const t = Math.max(0, Math.floor(num(s)));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

const checkMenu = (kind, spec) => {
  if (typeof kind !== 'string' || !kind) throw new Error('registerMenu needs a kind');
  if (MENU_COPY[kind]) throw new Error(`HUD menu ${kind} is a session menu`);
  if (typeof spec?.render !== 'function') throw new Error(`HUD menu ${kind} needs render()`);
  for (const b of spec.buttons || []) {
    if (!b || typeof b.action !== 'string') throw new Error(`HUD menu ${kind}: bad button`);
  }
};

/**
 * @param {object} o
 * @param {Document} o.doc
 * @param {HTMLElement} o.layer     menu layer the card renders into
 * @param {() => object} o.getS     current resolved strings
 * @param {(action:string) => void} o.emit
 */
export const createMenus = ({ doc, layer, getS, emit }) => {
  const registry = new Map();
  const el = (tag, cls, parent, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent?.appendChild(node);
    return node;
  };

  const button = (parent, text, action, primary = false) => {
    const b = el('button', `afx-btn${primary ? ' primary' : ''}`, parent, text);
    b.type = 'button';
    b.dataset.action = action;
    b.addEventListener('click', () => emit(action));
    return b;
  };

  const controls = (card, list) => {
    const S = getS();
    const title = typeof S.controls === 'string' ? S.controls : S.controlsTitle;
    const dl = el('dl', 'afx-ctl', card);
    dl.setAttribute('aria-label', title ?? 'Controls');
    for (const [keysText, labelKey] of list) {
      const dt = el('dt', '', dl);
      const text = String(keysText);
      for (const k of text.split(text.includes(' / ') ? ' / ' : ' ')) el('kbd', 'afx-key', dt, k);
      el('dd', '', dl, S[labelKey] ?? labelKey);
    }
  };

  const stats = (card, value) => {
    const S = getS();
    const rows = Array.isArray(value)
      ? value
      : STAT_KEYS.filter((k) => value && value[k] !== undefined).map((k) => ({
          label: S[k] ?? k,
          value: k === 'time' ? fmtTime(value[k]) : Math.round(num(value[k])),
        }));
    if (!rows.length) return;
    const grid = el('div', 'afx-stats', card);
    for (const { label, value: v } of rows) {
      const cell = el('div', 'afx-stat', grid);
      el('span', 'afx-lbl', cell, label);
      el('b', '', cell, v);
    }
  };

  const sessionButtons = (btns, kind, data) => {
    const S = getS();
    if (kind === 'start') {
      const start = button(btns, data.loading ? S.loading : S.start, 'start', true);
      start.disabled = Boolean(data.loading);
    } else if (kind === 'pause') {
      button(btns, S.resume, 'resume', true);
      button(btns, S.restart, 'restart');
    } else if (MENU_COPY[kind]) {
      button(btns, S.playAgain, 'restart', true);
    }
    if (MENU_COPY[kind]) button(btns, S.quit, 'quit');
  };

  const renderCustom = (card, custom, data) => {
    const S = getS();
    const ui = { el, button, controls, stats, kit: createUikit({ doc, emit: (a) => emit(a), S }) };
    try {
      custom.render(card, data, S, ui);
    } catch (err) {
      console.warn('[hud] menu renderer failed', err);
    }
  };

  /** Renders `kind` into the layer and returns the card. Throws on an unknown kind. */
  const render = (kind, data = {}) => {
    const custom = registry.get(data?.kind) ?? registry.get(kind) ?? null;
    if (!MENU_COPY[kind] && !custom) throw new Error(`Unknown HUD menu ${kind}`);
    const S = getS();
    layer.textContent = '';
    const card = el('div', 'afx-card afx-glass', layer);
    card.dataset.kind = kind;
    if (custom) card.dataset.menu = data?.kind ?? kind;
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.id = `afx-menu-${kind}`;
    const [eyebrowKey, titleKey] = MENU_COPY[kind] ?? [`${kind}Eyebrow`, kind];
    el('div', 'afx-eyebrow', card, data.eyebrow ?? S[eyebrowKey] ?? '');
    const h = el('h2', '', card, data.title ?? S[titleKey] ?? '');
    h.id = `${card.id}-title`;
    card.setAttribute('aria-labelledby', h.id);
    const sub = data.subtitle ?? data.reason ?? (kind === 'start' ? S.subtitle : '');
    if (sub) el('p', '', card, sub);
    if (custom) renderCustom(card, custom, data);
    else {
      const ctl = data.controls || (Array.isArray(S.controls) ? S.controls : CONTROLS);
      if (kind === 'start' || kind === 'pause') controls(card, ctl);
      if (kind === 'victory' || kind === 'defeat') stats(card, data.stats);
      if (kind === 'start' && data.loading && Number.isFinite(data.progress)) {
        const prog = el('div', 'afx-prog', card);
        el('i', '', prog).style.transform = `scaleX(${clamp01(data.progress)})`;
      }
    }
    const btns = el('div', 'afx-btns', card);
    if (custom?.buttons) {
      for (const b of custom.buttons)
        button(btns, S[b.key] ?? b.key ?? b.action, b.action, b.primary);
    } else sessionButtons(btns, kind, data);
    return card;
  };

  return {
    render,
    has: (kind) => Boolean(MENU_COPY[kind] || registry.has(kind)),
    registerMenu(kind, spec) {
      checkMenu(kind, spec);
      registry.set(kind, { render: spec.render, buttons: spec.buttons ?? null });
      return () => registry.get(kind)?.render === spec.render && registry.delete(kind);
    },
  };
};
