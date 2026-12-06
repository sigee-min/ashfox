'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { registerSdkTextExtensions } = require('../../shared/sdkLibrary');

const PEAK_BAR_COUNT = 96;

const formatByteSize = (byteLength) => {
  if (byteLength >= 1024 * 1024) {
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(byteLength / 1024))} KB`;
};

let cachedEngine = null;
let cachedAudio = null;
const ensureTsNode = () => {
  registerSdkTextExtensions(path.resolve(__dirname, '../../..'));
  if (!require.extensions['.ts']) {
    require('ts-node').register({
      transpileOnly: true,
      compilerOptions: { module: 'CommonJS', moduleResolution: 'Node' },
    });
  }
};
const loadEngine = () => {
  if (cachedEngine) return cachedEngine;
  ensureTsNode();
  cachedEngine = require('@ashfox/engine-core');
  return cachedEngine;
};
const loadAudio = () => {
  if (cachedAudio) return cachedAudio;
  ensureTsNode();
  cachedAudio = require('@ashfox/audio-core');
  return cachedAudio;
};

const inspectGlbMeta = (bytes) => loadEngine().inspectGlbSummary(bytes);

const parsePngDimensions = (bytes) => {
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Invalid PNG header');
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
};

const sampleWavPeaks = (wav, { channels, bytesPerSample, frameSize, frames, dataOffset }) =>
  Array.from({ length: PEAK_BAR_COUNT }, (_, i) => {
    const start = Math.floor((i * frames) / PEAK_BAR_COUNT);
    const end = Math.max(start + 1, Math.floor(((i + 1) * frames) / PEAK_BAR_COUNT));
    let peak = 0;
    for (let f = start; f < end; f += 1) {
      for (let ch = 0; ch < channels; ch += 1) {
        const sampleOffset = dataOffset + f * frameSize + ch * bytesPerSample;
        if (sampleOffset + 2 <= wav.length) {
          peak = Math.max(peak, Math.abs(wav.readInt16LE(sampleOffset)) / 32768);
        }
      }
    }
    return Number(Math.min(1, peak).toFixed(3));
  });

const parseWavInfo = (wav) => {
  const { channels, sampleRate, bitsPerSample, dataOffset, dataSize } = loadAudio().inspectWav(wav);
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const frameSize = bytesPerSample * channels;
  const frames = Math.floor(dataSize / frameSize);
  return {
    channels,
    sampleRate,
    durationSec: Number((frames / sampleRate).toFixed(2)),
    peaks: sampleWavPeaks(wav, { channels, bytesPerSample, frameSize, frames, dataOffset }),
    byteLength: wav.byteLength,
  };
};

const writeWaveSvg = (outDir, peaks, svgName, color) => {
  const maximum = Math.max(...peaks, 1e-8);
  const bars = peaks
    .map((peak, i) => {
      const height = Math.max(3, (peak / maximum) * 128);
      return `<rect x="${i * 5}" y="${(80 - height / 2).toFixed(1)}" width="3" height="${height.toFixed(1)}" rx="1.5" fill="${color}"/>`;
    })
    .join('');
  const svgBytes = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PEAK_BAR_COUNT * 5} 160">${bars}</svg>`,
  );
  fs.writeFileSync(path.join(outDir, svgName), svgBytes);
  return svgBytes;
};

module.exports = {
  inspectGlbMeta,
  parsePngDimensions,
  parseWavInfo,
  writeWaveSvg,
  formatByteSize,
};
