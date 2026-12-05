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
 * The compiled `.structure.json` beside a structure GLB (`<name>.glb` -> `<name>.structure.json`):
 * colliders, zones and navigation for runtimes. Null when the build shipped no meta.
 */
const loadPlayableMeta = async (glbUrl, signal) => {
  const u = new URL(glbUrl);
  if (!u.pathname.endsWith('.glb')) return null;
  u.pathname = `${u.pathname.slice(0, -'.glb'.length)}.structure.json`;
  const res = await fetch(u.href, { signal });
  return res.ok ? res.json() : null;
};

/**
 * Stands each settlement placement's structure GLB on its flattened pad. The world
 * export carries terrain only; placements name a structure, a pad position and a
 * facing (south = 0deg, east = 90deg), which maps directly onto a Y rotation of the
 * structure's own south-facing frame.
 */
const placeSettlementStructures = async (manifest, structures, signal) => {
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const placements = (manifest.settlements || []).flatMap((s) => s.placements || []);
  const ids = [...new Set(placements.map((p) => p.structure))].filter((id) => structures?.[id]);
  if (ids.length === 0) return group;
  const templates = new Map(
    await Promise.all(
      ids.map(async (id) => {
        const url = new URL(structures[id], window.location.href).href;
        const [gltf, playable] = await Promise.all([
          loadGlbFromCache(url, { signal }),
          loadPlayableMeta(url, signal),
        ]);
        return [id, { scene: gltf.scene, playable }];
      }),
    ),
  );
  for (const p of placements) {
    const template = templates.get(p.structure);
    if (!template) continue;
    const building = template.scene.clone(true);
    if (template.playable) building.userData.playable = template.playable;
    building.name = `structure_${p.alias}`;
    building.position.set(p.position[0], p.position[1], p.position[2]);
    building.rotation.y = THREE.MathUtils.degToRad(p.facingDeg || 0);
    building.userData.placement = p.alias;
    group.add(building);
  }
  return group;
};

const attachFloraWindHook = (root, floraUniforms) => {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat || mat.name !== 'world_flora_mask') continue;
      const cfg = mat.userData?.ashfoxFlora;
      if (!cfg?.windSway) continue;
      const timeUniform = (mat.userData.__ashfoxFloraTime ??= { value: 0 });
      floraUniforms.add(timeUniform);
      if (mat.userData.__ashfoxFloraBound) continue;
      mat.userData.__ashfoxFloraBound = true;
      const amp = typeof cfg.swayAmplitude === 'number' ? cfg.swayAmplitude : 0.08;
      const freq = typeof cfg.swayFrequency === 'number' ? cfg.swayFrequency : 1.6;
      mat.customProgramCacheKey = () => 'ashfox_flora_sway';
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uFloraTime = timeUniform;
        shader.uniforms.uFloraAmp = { value: amp };
        shader.uniforms.uFloraFreq = { value: freq };
        shader.vertexShader =
          '#ifndef USE_UV1\nattribute vec2 uv1;\n#endif\nuniform float uFloraTime;\nuniform float uFloraAmp;\nuniform float uFloraFreq;\n' +
          shader.vertexShader;
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nfloat swayW = uv1.y * uv1.y;\nfloat swayP = position.x * 0.7 + position.z * 0.5 + uFloraTime * uFloraFreq;\ntransformed.x += sin(swayP) * uFloraAmp * swayW;\ntransformed.z += cos(swayP * 0.85) * uFloraAmp * 0.7 * swayW;',
        );
      };
      mat.needsUpdate = true;
    }
  });
};

/**
 * Loads a compiled Ashfox `.world.json` manifest together with its horizon, canopy,
 * and terrain chunk GLBs into a unified `THREE.Group` ready for Studio rendering,
 * plus the chunk height bins keyed `cx_cz`.
 */
export const loadWorldFromManifestUrl = async (
  manifestUrl,
  { onProgress, signal, structures } = {},
) => {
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

  // Terrain height bins are optional sidecars; simulations build physics terrain from them.
  const heightBins = new Map();
  const heightsPromise = Promise.all(
    (manifest.chunks || []).map(async (chunk) => {
      const url = resolveRelativeUrl(`chunks/c_${chunk.cx}_${chunk.cz}.height.bin`, manifestUrl);
      try {
        const binRes = await fetch(url, { signal });
        if (!binRes.ok) return;
        heightBins.set(`${chunk.cx}_${chunk.cz}`, new Uint16Array(await binRes.arrayBuffer()));
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
      }
    }),
  );

  const structuresPromise = placeSettlementStructures(manifest, structures, signal);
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
  const floraUniforms = new Set();
  for (const part of loaded) {
    part.scene.name = part.name;
    attachFloraWindHook(part.scene, floraUniforms);
    root.add(part.scene);
  }
  root.userData.updateFlora = (dt) => {
    if (!(dt > 0)) return;
    for (const u of floraUniforms) u.value += dt;
  };
  root.add(await structuresPromise);
  await heightsPromise;
  onProgress?.(1);
  return { scene: root, animations: [], manifest, heightBins };
};
