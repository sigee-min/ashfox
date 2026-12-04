export const STDLIB_DOMAINS = ['all', 'core', 'model', 'structure', 'vfx', 'sprite', 'sound'];

const STDLIB_DOMAIN_COPY = {
  all: 'studioAll',
  core: 'stdlibDomainCore',
  model: 'stdlibDomainModel',
  structure: 'stdlibDomainStructure',
  vfx: 'stdlibDomainVfx',
  sprite: 'stdlibDomainSprite',
  sound: 'stdlibDomainSound',
};

let stdlibCachePromise = null;

export const normalizeStdSpecifier = (raw) => {
  const clean = String(raw || '')
    .trim()
    .replace(/\.ashfox$/u, '')
    .replace(/^\/+|\/+$/gu, '');
  if (!clean) return '';
  return clean.startsWith('std/') ? clean : `std/${clean}`;
};

export const stdlibDomainLabel = (domain, copy) => copy[STDLIB_DOMAIN_COPY[domain]] || domain;

export const formatStdlibCount = (template, count) =>
  String(template || '').replace('{count}', String(count));

export const buildStdlibIndex = (entries) => {
  const map = new Map();
  for (const entry of entries) {
    const parts = [
      entry.specifier,
      entry.id,
      entry.domain,
      entry.category,
      entry.module,
      entry.unitId,
      ...(entry.imports || []),
      ...(entry.exports || []).flatMap((exp) => [exp.name, exp.kind, exp.target]),
      ...(entry.params || []).flatMap((p) => [p.name, p.type, p.defaultValue]),
    ];
    map.set(entry.specifier, {
      entry,
      hay: parts.filter(Boolean).join(' ').toLowerCase(),
    });
  }
  return map;
};

export const collectStdlibCategories = (entries, domain) => {
  const seen = new Set();
  for (const entry of entries) {
    if ((domain === 'all' || entry.domain === domain) && entry.category) {
      seen.add(entry.category);
    }
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
};

export const filterStdlib = (entries, index, state) => {
  const q = state.query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (state.stdlibDomain !== 'all' && entry.domain !== state.stdlibDomain) return false;
    if (state.category !== 'all' && entry.category !== state.category) return false;
    if (!q) return true;
    return index.get(entry.specifier)?.hay.includes(q) ?? false;
  });
};

export const loadStdlibCatalog = async (url) => {
  if (!url) return [];
  if (!stdlibCachePromise) {
    // Only a successful load is cached; a failure clears the slot so the next call refetches.
    stdlibCachePromise = fetch(url)
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .catch((err) => {
        stdlibCachePromise = null;
        throw err;
      });
  }
  return stdlibCachePromise;
};
