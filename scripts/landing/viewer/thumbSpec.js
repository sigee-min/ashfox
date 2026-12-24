'use strict';

const normalizePeakTimeSec = (value) => {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
};

const normalizeThumbSpec = (spec) => {
  const src = typeof spec?.src === 'string' ? spec.src : '';
  if (!src) return null;
  const peakTimeSec = normalizePeakTimeSec(spec.peakTimeSec);
  return {
    src,
    domain: spec.domain || 'model',
    ...(peakTimeSec !== undefined ? { peakTimeSec } : {}),
  };
};

const createThumbSpec = (entry, { stripQuery = false } = {}) => {
  const rawSrc = typeof entry?.outputHref === 'string' ? entry.outputHref : '';
  const src = stripQuery ? rawSrc.split('?')[0] : rawSrc;
  const peakTimeSec = normalizePeakTimeSec(entry?.peakTimeSec);
  return {
    src,
    domain: entry?.domain || 'model',
    ...(peakTimeSec !== undefined ? { peakTimeSec } : {}),
  };
};

const formatThumbAttrs = (entry, escapeAttr) => {
  const spec = createThumbSpec(entry);
  const attrs = [
    ['data-thumb-src', spec.src],
    ['data-thumb-domain', spec.domain],
  ];
  if (spec.peakTimeSec !== undefined) attrs.push(['data-thumb-peak', String(spec.peakTimeSec)]);
  return attrs.map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('');
};

const parseThumbSpec = (dataset) => {
  if (!dataset) return null;
  return normalizeThumbSpec({
    src: dataset.thumbSrc,
    domain: dataset.thumbDomain,
    peakTimeSec: dataset.thumbPeak,
  });
};

const thumbSpecKey = (spec) => {
  const normalized = normalizeThumbSpec(spec);
  if (!normalized) return '';
  return JSON.stringify([normalized.src, normalized.domain, normalized.peakTimeSec ?? null]);
};

module.exports = {
  createThumbSpec,
  formatThumbAttrs,
  normalizeThumbSpec,
  parseThumbSpec,
  thumbSpecKey,
};
