'use strict';

/**
 * Normalizes audio waveform peaks to `[0, 1]` against the maximum absolute
 * amplitude (floored at `minCeiling`).
 */
const normalizeWaveformPeaks = (peaks, minCeiling = 1e-8) => {
  if (!Array.isArray(peaks) || peaks.length === 0) return [];
  let maxPeak = minCeiling;
  for (let i = 0; i < peaks.length; i += 1) {
    const abs = Math.abs(Number(peaks[i]) || 0);
    if (abs > maxPeak) maxPeak = abs;
  }
  return peaks.map((peak) => Math.min(1, Math.abs(Number(peak) || 0) / maxPeak));
};

/**
 * Computes centered vertical waveform bar geometry descriptors shared by the
 * landing SVG builder, Asset Studio canvas stage, and CLI dev viewer.
 */
const computeWaveformBars = (
  peaks,
  {
    width,
    height,
    paddingY = 0,
    minBarHeight = 3,
    barWidthRatio = 0.62,
    minBarWidth = 2,
    minCeiling = 1e-8,
  },
) => {
  const normalized = normalizeWaveformPeaks(peaks, minCeiling);
  if (normalized.length === 0) return [];
  const slot = width / normalized.length;
  const barWidth = Math.max(minBarWidth, slot * barWidthRatio);
  const maxBarHeight = Math.max(minBarHeight, height - paddingY * 2);
  const midY = height / 2;
  return normalized.map((amp, index) => {
    const barHeight = Math.max(minBarHeight, amp * maxBarHeight);
    return {
      index,
      ratio: index / normalized.length,
      x: index * slot + (slot - barWidth) * 0.5,
      y: midY - barHeight / 2,
      width: barWidth,
      height: barHeight,
    };
  });
};

/** Renders a deterministic SVG waveform using the canonical `computeWaveformBars` layout. */
const renderWaveformSvg = (
  peaks,
  {
    color = '#e69a43',
    barStep = 5,
    barWidth = 3,
    height = 160,
    maxBarHeight = 128,
    minBarHeight = 3,
    rx = 1.5,
  } = {},
) => {
  const totalWidth = peaks.length * barStep;
  const paddingY = (height - maxBarHeight) / 2;
  const bars = computeWaveformBars(peaks, {
    width: totalWidth,
    height,
    paddingY,
    minBarHeight,
    barWidthRatio: barWidth / barStep,
    minBarWidth: barWidth,
  });
  const rects = bars
    .map(
      (bar, index) =>
        `<rect x="${index * barStep}" y="${bar.y.toFixed(1)}" width="${barWidth}" height="${bar.height.toFixed(1)}" rx="${rx}" fill="${color}"/>`,
    )
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${height}">${rects}</svg>`;
};

module.exports = Object.freeze({
  computeWaveformBars,
  normalizeWaveformPeaks,
  renderWaveformSvg,
});
