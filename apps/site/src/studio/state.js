export const DOMAINS = ['all', 'model', 'structure', 'world', 'vfx', 'sprite', 'tile', 'sound'];

export const is3dDomain = (domain) =>
  domain === 'model' || domain === 'structure' || domain === 'world' || domain === 'vfx';

export const is2dDomain = (domain) => domain === 'sprite' || domain === 'tile';

const CODE_PANE_SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  ' ',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

/** Scroll keys typed inside a focusable code pane (`pre`) belong to the pane, not the studio. */
export const isCodePaneScrollKey = (event) =>
  CODE_PANE_SCROLL_KEYS.has(event.key) &&
  typeof event.target?.closest === 'function' &&
  event.target.closest('pre') !== null;

export const FLY_MOVEMENT_CODES = Object.freeze({
  forward: Object.freeze(['KeyW', 'ArrowUp']),
  backward: Object.freeze(['KeyS', 'ArrowDown']),
  right: Object.freeze(['KeyD', 'ArrowRight']),
  left: Object.freeze(['KeyA', 'ArrowLeft']),
  up: Object.freeze(['Space']),
  down: Object.freeze(['ShiftLeft', 'ShiftRight', 'KeyC', 'KeyQ']),
});
const flyMoveCodes = new Set(Object.values(FLY_MOVEMENT_CODES).flat());

/** Assign each key gesture to the browser, Studio, or the active camera. */
export const shortcutOwner = (event, mode) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || document.hidden) {
    return 'native';
  }
  if (event.key === 'Escape') return 'studio';
  const target = event.target;
  if (
    target?.isContentEditable ||
    target?.closest?.('input, textarea, select, [contenteditable]') ||
    isCodePaneScrollKey(event) ||
    (event.key === ' ' && target?.closest?.('button, a'))
  )
    return 'native';
  if (event.key === '/') return 'studio';
  if (mode === 'gallery') return 'native';
  if (event.code === 'KeyR') return 'camera';
  if (mode === 'fly') {
    if (flyMoveCodes.has(event.code)) return 'camera';
    return event.key.toLowerCase() === 'f' && !document.pointerLockElement ? 'studio' : 'native';
  }
  return 'studio';
};

export const buildCatalogIndex = (catalog) => {
  const map = new Map();
  for (const entry of catalog) {
    const parts = [
      entry.id,
      entry.domain,
      entry.genre,
      entry.category,
      entry.name?.en,
      entry.name?.ko,
      entry.summary?.en,
      entry.summary?.ko,
      ...(entry.tags || []),
    ];
    map.set(entry.id, {
      entry,
      hay: parts.filter(Boolean).join(' ').toLowerCase(),
    });
  }
  return map;
};

export const collectGenres = (catalog, domain) => {
  const seen = new Set();
  for (const entry of catalog) {
    if ((domain === 'all' || entry.domain === domain) && entry.genre) {
      seen.add(entry.genre);
    }
  }
  return [...seen];
};

export const filterCatalog = (catalog, index, state) => {
  const q = state.query.trim().toLowerCase();
  return catalog.filter((entry) => {
    if (state.domain !== 'all' && entry.domain !== state.domain) return false;
    if (state.genre !== 'all' && entry.genre !== state.genre) return false;
    if (!q) return true;
    return index.get(entry.id)?.hay.includes(q) ?? false;
  });
};

export const readInitialState = () => {
  const params = new URLSearchParams(window.location.search);
  const rawDomain = params.get('domain') || 'all';
  // Keep the URL's selection request intact until the controller applies the active filters.
  const requestedAsset = params.get('asset') || '';
  return {
    mode: requestedAsset ? 'stage' : 'gallery',
    domain: DOMAINS.includes(rawDomain) ? rawDomain : 'all',
    genre: params.get('genre') || 'all',
    query: params.get('q') || '',
    page: Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1),
    id: requestedAsset,
  };
};

const setParam = (url, key, value, empty = 'all') => {
  if (!value || value === empty) url.searchParams.delete(key);
  else url.searchParams.set(key, value);
};

export const syncUrl = (state, { push = false } = {}) => {
  const url = new URL(window.location.href);
  setParam(url, 'domain', state.domain);
  setParam(url, 'genre', state.genre);
  setParam(url, 'q', state.query.trim(), '');
  setParam(url, 'page', state.mode === 'gallery' && state.page > 1 ? String(state.page) : '', '');
  setParam(url, 'asset', state.mode === 'stage' ? state.id : '', '');
  const next = url.toString();
  if (next === window.location.href) return;
  if (push) window.history.pushState(null, '', next);
  else window.history.replaceState(null, '', next);
};

// The current attempt owns feedback and its timer; a render reset retires both.
const copyAttempts = new WeakMap();

export const resetCopyButton = (btn, label) => {
  if (!btn) return;
  const timer = copyAttempts.get(btn)?.timer;
  if (timer !== undefined) window.clearTimeout(timer);
  copyAttempts.delete(btn);
  btn.textContent = label;
  btn.title = '';
};

export const copyAndFlash = async (btn, text, copy, fallbackLabel) => {
  resetCopyButton(btn, fallbackLabel);
  const attempt = {};
  copyAttempts.set(btn, attempt);
  const copied = await window.ashfoxCopyText(text);
  if (copyAttempts.get(btn) !== attempt) return copied;
  btn.textContent = copied ? copy.copied : copy.retry;
  btn.title = copied ? '' : copy.copyFailed;
  if (copied) {
    attempt.timer = window.setTimeout(() => {
      if (copyAttempts.get(btn) === attempt) resetCopyButton(btn, fallbackLabel);
    }, 1400);
  }
  return copied;
};
