import { STDLIB_DOMAINS, normalizeStdSpecifier } from './stdlibState.js';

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

export const formatCountLabel = (template, count) =>
  String(template || '').replace('{count}', String(count));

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
  const requestedStd = normalizeStdSpecifier(params.get('std'));
  const isStdlib = params.get('source') === 'stdlib' || Boolean(requestedStd);
  const rawDomain = params.get('domain') || 'all';
  const domain = DOMAINS.includes(rawDomain) ? rawDomain : 'all';
  const stdlibDomain = STDLIB_DOMAINS.includes(rawDomain) ? rawDomain : 'all';
  const genre = params.get('genre') || 'all';
  const category = params.get('category') || 'all';
  const query = params.get('q') || '';
  const requestedAsset = params.get('asset');
  const hasAsset = Boolean(requestedAsset);
  const validAsset = requestedAsset && catalog.some((item) => item.id === requestedAsset);
  return {
    source: isStdlib ? 'stdlib' : 'showcase',
    mode: isStdlib ? (requestedStd ? 'workbench' : 'gallery') : hasAsset ? 'workbench' : 'gallery',
    domain,
    stdlibDomain,
    genre,
    category,
    query,
    id: validAsset ? requestedAsset : catalog[0]?.id || '',
    stdId: requestedStd,
  };
};

export const syncUrl = (state, { push = false } = {}) => {
  const url = new URL(window.location.href);
  if (state.source === 'stdlib') {
    url.searchParams.set('source', 'stdlib');
    url.searchParams.delete('asset');
    url.searchParams.delete('genre');
    if (state.stdlibDomain === 'all') url.searchParams.delete('domain');
    else url.searchParams.set('domain', state.stdlibDomain);
    if (state.category === 'all') url.searchParams.delete('category');
    else url.searchParams.set('category', state.category);
    if (!state.query.trim()) url.searchParams.delete('q');
    else url.searchParams.set('q', state.query.trim());
    if (state.mode === 'workbench' && state.stdId) url.searchParams.set('std', state.stdId);
    else url.searchParams.delete('std');
  } else {
    url.searchParams.delete('source');
    url.searchParams.delete('std');
    url.searchParams.delete('category');
    if (state.domain === 'all') url.searchParams.delete('domain');
    else url.searchParams.set('domain', state.domain);
    if (state.genre === 'all') url.searchParams.delete('genre');
    else url.searchParams.set('genre', state.genre);
    if (!state.query.trim()) url.searchParams.delete('q');
    else url.searchParams.set('q', state.query.trim());
    if (state.mode === 'workbench' && state.id) url.searchParams.set('asset', state.id);
    else url.searchParams.delete('asset');
  }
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
