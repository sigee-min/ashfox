'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { renderWaveformSvg } = require('@ashfox/internal-contracts');
const { registerSdkTextExtensions } = require('../../shared/sdkLibrary');

const PEAK_BAR_COUNT = 96;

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
  const svgBytes = Buffer.from(renderWaveformSvg(peaks, { color }));
  fs.writeFileSync(path.join(outDir, svgName), svgBytes);
  return svgBytes;
};

const landingLookDefines = () => {
  ensureTsNode();
  const { presetLook } = require('../../../apps/cli/src/observe/studioLook.ts');
  return {
    ASHFOX_DEFAULT_LOOK: JSON.stringify(presetLook('sunlit_voxel')),
    ASHFOX_VFX_LOOK: JSON.stringify(presetLook('moonlit_lantern')),
  };
};

module.exports = {
  landingLookDefines,
  inspectGlbMeta,
  parsePngDimensions,
  parseWavInfo,
  writeWaveSvg,
};
