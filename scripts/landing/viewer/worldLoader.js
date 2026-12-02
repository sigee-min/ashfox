import * as THREE from 'three';
import { loadGlbFromCache } from './cache.js';

export const isWorldManifestUrl = (url) =>
  typeof url === 'string' && url.split('?')[0].endsWith('.world.json');

const resolveRelativeUrl = (relPath, baseUrl) =>
  new URL(relPath, new URL(baseUrl, window.location.href)).href;

const collectWorldFiles = (manifest, manifestUrl) => {
  const items = [];
  const chunks = manifest.chunks || [];
  if (manifest.horizonFile && chunks.length === 0) {
    items.push({
      name: 'world_horizon',
      url: resolveRelativeUrl(manifest.horizonFile, manifestUrl),
    });
  }
  if (manifest.canopyFile) {
    items.push({
      name: 'world_canopy',
      url: resolveRelativeUrl(manifest.canopyFile, manifestUrl),
    });
  }
  for (const chunk of chunks) {
    items.push({
      name: `c_${chunk.cx}_${chunk.cz}`,
      url: resolveRelativeUrl(`chunks/c_${chunk.cx}_${chunk.cz}.glb`, manifestUrl),
    });
  }
  return items;
};

/**
 * Loads a compiled Ashfox `.world.json` manifest together with its horizon, canopy,
 * and terrain chunk GLBs into a unified `THREE.Group` ready for Studio rendering.
 */
export const loadWorldFromManifestUrl = async (manifestUrl, { onProgress, signal } = {}) => {
  const res = await fetch(manifestUrl, { signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch world manifest (${res.status}): ${manifestUrl}`);
  }
  const manifest = await res.json();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const files = collectWorldFiles(manifest, manifestUrl);
  const perFileProgress = new Float64Array(Math.max(1, files.length));
  const emitTotalProgress = () => {
    if (!onProgress || files.length === 0) return;
    let sum = 0;
    for (let i = 0; i < files.length; i += 1) sum += perFileProgress[i];
    onProgress(0.08 + 0.92 * (sum / files.length));
  };
  onProgress?.(0.08);

  const loaded = await Promise.all(
    files.map(async (item, index) => {
      const gltf = await loadGlbFromCache(item.url, {
        signal,
        onProgress: (p) => {
          perFileProgress[index] = p;
          emitTotalProgress();
        },
      });
      return { name: item.name, scene: gltf.scene };
    }),
  );

  const root = new THREE.Group();
  root.name = `world_${manifest.id || 'scene'}`;
  root.userData.worldMeta = {
    size: manifest.size || 256,
    heightMin: manifest.heightMin ?? -20,
    heightMax: manifest.heightMax ?? 90,
    worldState: manifest.worldState || null,
  };
  for (const part of loaded) {
    part.scene.name = part.name;
    root.add(part.scene);
  }
  onProgress?.(1);
  return { scene: root, animations: [], manifest };
};
