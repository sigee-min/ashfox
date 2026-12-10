'use strict';

const normalizePeakTimeSec = (value) => {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
};

const normalizeStructures = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw)
    .filter(
      ([id, href]) =>
        typeof id === 'string' && id.length > 0 && typeof href === 'string' && href.length > 0,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const parseStructuresAttr = (raw) => {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return normalizeStructures(JSON.parse(raw));
  } catch {
    return undefined;
  }
};

const normalizeThumbSpec = (spec) => {
  const src = typeof spec?.src === 'string' ? spec.src : '';
  if (!src) return null;
  const peakTimeSec = normalizePeakTimeSec(spec.peakTimeSec);
  const structures = normalizeStructures(spec.structures);
  return {
    src,
    domain: spec.domain || 'model',
    ...(peakTimeSec !== undefined ? { peakTimeSec } : {}),
    ...(structures ? { structures } : {}),
  };
};

const createThumbSpec = (entry, { stripQuery = false } = {}) => {
  const rawSrc = typeof entry?.outputHref === 'string' ? entry.outputHref : '';
  const src = stripQuery ? rawSrc.split('?')[0] : rawSrc;
  const peakTimeSec = normalizePeakTimeSec(entry?.peakTimeSec);
  const structures = normalizeStructures(entry?.structures);
  return {
    src,
    domain: entry?.domain || 'model',
    ...(peakTimeSec !== undefined ? { peakTimeSec } : {}),
    ...(structures ? { structures } : {}),
  };
};

const formatThumbAttrs = (entry, escapeAttr) => {
  const spec = createThumbSpec(entry);
  const attrs = [
    ['data-thumb-src', spec.src],
    ['data-thumb-domain', spec.domain],
  ];
  if (spec.peakTimeSec !== undefined) attrs.push(['data-thumb-peak', String(spec.peakTimeSec)]);
  if (spec.structures) attrs.push(['data-thumb-structures', JSON.stringify(spec.structures)]);
  return attrs.map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('');
};

const parseThumbSpec = (dataset) => {
  if (!dataset) return null;
  return normalizeThumbSpec({
    src: dataset.thumbSrc,
    domain: dataset.thumbDomain,
    peakTimeSec: dataset.thumbPeak,
    structures: parseStructuresAttr(dataset.thumbStructures),
  });
};

const thumbSpecKey = (spec) => {
  const normalized = normalizeThumbSpec(spec);
  if (!normalized) return '';
  return JSON.stringify([
    normalized.src,
    normalized.domain,
    normalized.peakTimeSec ?? null,
    normalized.structures ?? null,
  ]);
};

module.exports = {
  createThumbSpec,
  formatThumbAttrs,
  normalizeThumbSpec,
  parseThumbSpec,
  thumbSpecKey,
};
