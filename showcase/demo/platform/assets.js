import * as THREE from 'three';
import { readHooks } from './colliders.js';

const KINDS = ['models', 'vfx'];

const emptyHooks = () => ({ capsule: null, hitzones: [], cues: [], meta: {}, anchors: {} });

/** Disposes geometry, materials and textures owned by a template scene. */
export const disposeTemplate = (root) => {
  root?.traverse?.((obj) => {
    if (!obj.isMesh) return;
    obj.geometry?.dispose?.();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (!m) continue;
      for (const key of Object.keys(m)) {
        if (m[key]?.isTexture) m[key].dispose();
      }
      m.dispose?.();
    }
  });
};

const findLod0 = (root) => {
  let hit = null;
  root.traverse((obj) => {
    if (!hit && /LOD0$/.test(obj.name || '')) hit = obj;
  });
  return hit;
};

/** Local AABB of the LOD0 node (or the whole scene) as `{ min:[x,y,z], max:[x,y,z] }`. */
export const computeBounds = (scene) => {
  if (!scene?.isObject3D) return null;
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(findLod0(scene) || scene);
  if (box.isEmpty()) return null;
  return { min: box.min.toArray(), max: box.max.toArray() };
};

const safeHooks = (gltf) => {
  try {
    return readHooks(gltf) || emptyHooks();
  } catch {
    return emptyHooks();
  }
};

const toRecord = (gltf) => ({
  scene: gltf.scene,
  animations: gltf.animations || [],
  hooks: safeHooks(gltf),
  bounds: computeBounds(gltf.scene),
});

// Pre-built templates (tests, headless): `{ scene?, animations?, hooks?, bounds? }`.
const fromInjected = (tpl) => {
  const scene = tpl?.isObject3D ? tpl : tpl?.scene || new THREE.Group();
  return {
    scene,
    animations: tpl?.animations || [],
    hooks: { ...emptyHooks(), ...(tpl?.hooks || {}) },
    bounds: tpl?.bounds ?? computeBounds(scene),
  };
};

const abortError = () => new DOMException('Aborted', 'AbortError');

/**
 * Loads every model and VFX GLB of a simulation once and keeps them as templates.
 *
 * @param {object} opts
 * @param {{models?:object, vfx?:object, sounds?:object}} opts.hrefs  `{ kind: { id: href } }`
 * @param {AbortSignal} [opts.signal]
 * @param {(fraction:number)=>void} [opts.onProgress]
 * @param {{models?:object, vfx?:object}} [opts.templates] pre-built templates (headless tests)
 */
/**
 * `loadGlb(href, { signal, onProgress })` resolves a parsed glTF. The host supplies it (the
 * site viewer passes its shared GLB cache), so the demo platform owns no network cache.
 */
export const createAssetLibrary = ({ hrefs = {}, signal, onProgress, templates, loadGlb } = {}) => {
  const store = { models: new Map(), vfx: new Map() };
  for (const kind of KINDS) {
    for (const [id, tpl] of Object.entries(templates?.[kind] || {})) {
      store[kind].set(id, fromInjected(tpl));
    }
  }
  let loading = null;
  let disposed = false;

  const loadAll = async () => {
    const jobs = [];
    for (const kind of KINDS) {
      for (const [id, href] of Object.entries(hrefs[kind] || {})) {
        if (!store[kind].has(id)) jobs.push({ kind, id, href });
      }
    }
    const progress = new Array(jobs.length).fill(0);
    const report = () => {
      if (!onProgress || !jobs.length) return;
      onProgress(progress.reduce((a, b) => a + b, 0) / jobs.length);
    };
    const loaded = [];
    try {
      await Promise.all(
        jobs.map(async (job, i) => {
          if (!job.href) throw new Error(`Missing ${job.kind} asset href for ${job.id}`);
          if (typeof loadGlb !== 'function')
            throw new Error('Asset library needs a loadGlb loader');
          const gltf = await loadGlb(job.href, {
            signal,
            onProgress: (p) => {
              progress[i] = p;
              report();
            },
          });
          loaded.push({ ...job, record: toRecord(gltf) });
        }),
      );
    } catch (err) {
      for (const item of loaded) disposeTemplate(item.record.scene);
      throw err;
    }
    if (signal?.aborted || disposed) {
      for (const item of loaded) disposeTemplate(item.record.scene);
      throw abortError();
    }
    for (const item of loaded) store[item.kind].set(item.id, item.record);
    onProgress?.(1);
  };

  return {
    soundHrefs: { ...(hrefs.sounds || {}) },
    load: () => {
      if (!loading) loading = loadAll();
      return loading;
    },
    has: (kind, id) => Boolean(store[kind]?.has(id)),
    template: (kind, id) => store[kind]?.get(id) || null,
    ids: (kind) => [...(store[kind]?.keys() || [])],
    dispose: () => {
      disposed = true;
      for (const kind of KINDS) {
        for (const record of store[kind].values()) disposeTemplate(record.scene);
        store[kind].clear();
      }
    },
  };
};
