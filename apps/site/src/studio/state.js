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

export const buildCatalogIndex = (catalog) => {
  const map = new Map();
  for (const entry of catalog) {
    const parts = [
      entry.id,
      entry.slug,
      entry.exportId,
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

export const readInitialState = (catalog) => {
  const params = new URLSearchParams(window.location.search);
  const rawDomain = params.get('domain') || 'all';
  const requestedAsset = params.get('asset');
  const validAsset = requestedAsset && catalog.some((item) => item.id === requestedAsset);
  return {
    mode: requestedAsset ? 'workbench' : 'gallery',
    domain: DOMAINS.includes(rawDomain) ? rawDomain : 'all',
    genre: params.get('genre') || 'all',
    query: params.get('q') || '',
    page: Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1),
    id: validAsset ? requestedAsset : catalog[0]?.id || '',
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
  setParam(url, 'asset', state.mode === 'workbench' ? state.id : '', '');
  const next = url.toString();
  if (next === window.location.href) return;
  if (push) window.history.pushState(null, '', next);
  else window.history.replaceState(null, '', next);
};

export const copyText = async (text) => {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.append(el);
  el.select();
  const ok = document.execCommand('copy');
  el.remove();
  if (!ok) throw new Error('Clipboard unavailable');
};

export const flashButtonLabel = (btn, label, fallback) => {
  if (!btn) return;
  const original = fallback || btn.dataset.defaultLabel || btn.textContent;
  btn.dataset.defaultLabel = original;
  btn.textContent = label;
  window.clearTimeout(Number(btn.dataset.flashTimer || 0));
  const timer = window.setTimeout(() => {
    btn.textContent = original;
  }, 1400);
  btn.dataset.flashTimer = String(timer);
};

export const copyTextSafe = async (text) => {
  try {
    await copyText(text);
    return true;
  } catch (err) {
    console.warn('Clipboard copy failed:', err);
    return false;
  }
};

export const copyAndFlash = async (btn, text, copiedLabel, fallbackLabel) => {
  if (!(await copyTextSafe(text))) return false;
  flashButtonLabel(btn, copiedLabel, fallbackLabel);
  return true;
};
