'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PEAK_BAR_COUNT = 96;

const formatByteSize = (byteLength) => {
  if (byteLength >= 1024 * 1024) {
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(byteLength / 1024))} KB`;
};

const parseGlbContainer = (bytes) => {
  if (bytes.length < 20 || bytes.subarray(0, 4).toString('ascii') !== 'glTF') {
    throw new Error('Invalid GLB container');
  }
  const jsonLength = bytes.readUInt32LE(12);
  const chunkType = bytes.readUInt32LE(16);
  if (chunkType !== 0x4e4f534a) {
    throw new Error('GLB missing JSON chunk');
  }
  return JSON.parse(bytes.subarray(20, 20 + jsonLength).toString('utf8'));
};

const nodeLodTier = (name) => {
  if (!name) return null;
  if (/_lod1$/i.test(name)) return 1;
  if (/_lod2$/i.test(name)) return 2;
  return /_lod0$/i.test(name) ? 0 : null;
};

const primitiveCounts = (prim, accessors) => {
  const mode = prim.mode ?? 4;
  const posIdx = prim.attributes?.POSITION;
  const verts = posIdx !== undefined ? (accessors[posIdx]?.count ?? 0) : 0;
  const idxOrPos = prim.indices ?? posIdx;
  const count = idxOrPos !== undefined ? (accessors[idxOrPos]?.count ?? 0) : 0;
  let tris = 0;
  if (mode === 4) tris = Math.floor(count / 3);
  else if (mode === 5 || mode === 6) tris = Math.max(0, count - 2);
  return { tris, verts };
};

const nodeInstances = (node, accessors) => {
  const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
  if (!attrs) return 1;
  const firstIdx = attrs.TRANSLATION ?? Object.values(attrs)[0];
  return firstIdx !== undefined ? Math.max(1, accessors[firstIdx]?.count ?? 1) : 1;
};

const collectExplicitTiers = (nodes) => {
  const explicitTiers = new Map();
  nodes.forEach((node, idx) => {
    const tier = nodeLodTier(node.name);
    if (tier !== null) explicitTiers.set(idx, tier);
    const lodIds = node.extensions?.MSFT_lod?.ids;
    if (!lodIds) return;
    if (!explicitTiers.has(idx)) explicitTiers.set(idx, 0);
    lodIds.forEach((targetIdx, pos) => {
      if (!explicitTiers.has(targetIdx)) explicitTiers.set(targetIdx, pos === 0 ? 1 : 2);
    });
  });
  return explicitTiers;
};

const inspectGlbMeta = (bytes) => {
  const gltf = parseGlbContainer(bytes);
  const nodes = gltf.nodes ?? [];
  const meshes = gltf.meshes ?? [];
  const accessors = gltf.accessors ?? [];
  const clips = (gltf.animations ?? []).map((clip) => clip.name).filter(Boolean);
  const explicitTiers = collectExplicitTiers(nodes);
  const visited = new Set();
  const trianglesByTier = [0, 0, 0];
  const verticesByTier = [0, 0, 0];
  const hasTier = [false, false, false];

  const visit = (idx, inheritedTier) => {
    if (visited.has(idx)) return;
    const node = nodes[idx];
    if (!node) return;
    visited.add(idx);
    const tier = explicitTiers.get(idx) ?? inheritedTier;
    if (explicitTiers.has(idx)) hasTier[tier] = true;
    if (node.mesh !== undefined) {
      const instances = nodeInstances(node, accessors);
      for (const prim of meshes[node.mesh]?.primitives ?? []) {
        const { tris, verts } = primitiveCounts(prim, accessors);
        trianglesByTier[tier] += tris * instances;
        verticesByTier[tier] += verts * instances;
      }
    }
    for (const child of node.children ?? []) visit(child, tier);
    for (const lodIdx of node.extensions?.MSFT_lod?.ids ?? []) visit(lodIdx, tier);
  };

  const roots = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? nodes.map((_, idx) => idx);
  for (const rootIdx of roots) visit(rootIdx, explicitTiers.get(rootIdx) ?? 0);
  nodes.forEach((_, idx) => {
    if (!visited.has(idx) && explicitTiers.has(idx)) visit(idx, explicitTiers.get(idx));
  });

  const lods = [0, 1, 2].filter((tier) => hasTier[tier]).map((tier) => `LOD${tier}`);
  return {
    triangles: trianglesByTier[0],
    vertices: verticesByTier[0],
    lods,
    clips,
    byteLength: bytes.byteLength,
  };
};

const parsePngDimensions = (bytes) => {
  if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Invalid PNG header');
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
};

const parseWavChunks = (wav) => {
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataSize = Math.max(0, wav.length - 44);
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === 'fmt ' && body + 16 <= wav.length) {
      channels = Math.max(1, wav.readUInt16LE(body + 2));
      sampleRate = Math.max(1, wav.readUInt32LE(body + 4));
      bitsPerSample = Math.max(8, wav.readUInt16LE(body + 14));
    } else if (chunkId === 'data') {
      dataOffset = body;
      dataSize = Math.min(chunkSize, Math.max(0, wav.length - body));
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  return { channels, sampleRate, bitsPerSample, dataOffset, dataSize };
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
  if (wav.length < 44 || wav.subarray(0, 4).toString('ascii') !== 'RIFF') {
    throw new Error('Invalid WAV header');
  }
  const { channels, sampleRate, bitsPerSample, dataOffset, dataSize } = parseWavChunks(wav);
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
