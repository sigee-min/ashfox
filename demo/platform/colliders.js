import { LAYER } from './physics.js';

/**
 * Level colliders built from a world manifest, plus the compiled Ashfox hook reader that
 * turns a model GLB's `extras.ashfox.hooks` into game-ready capsule, cue and anchor data.
 */

const PIXELS_PER_METRE = 16;
const MOVE_RADIUS_MIN = 0.28;
const MOVE_RADIUS_MAX = 0.4;
const STRUCTURE_WALL_HEIGHT = 6;

/** Converts a row-major (z outer) `n x n` u16 bin into Rapier column-major heights in metres. */
const binToHeights = (bin, n, hMin, span) => {
  const heights = new Float32Array(n * n);
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      heights[x * n + z] = hMin + (bin[z * n + x] / 65535) * span;
    }
  }
  return heights;
};

/**
 * One heightfield per chunk from its `(q+1)^2` u16 height bin (keys `"cx_cz"`). Returns the
 * created colliders.
 */
export const buildTerrainColliders = (physics, manifest, heightBins) => {
  const out = [];
  if (!manifest || !heightBins) return out;
  const size = manifest.size || 256;
  const chunkSize = manifest.chunkSize || 64;
  const origin = -size / 2;
  const hMin = manifest.heightMin ?? 0;
  const span = Math.max(1e-3, (manifest.heightMax ?? 1) - hMin);
  for (const [key, bin] of heightBins) {
    const [cx, cz] = String(key).split('_').map(Number);
    const n = Math.round(Math.sqrt(bin.length));
    if (!Number.isFinite(cx) || !Number.isFinite(cz) || n < 2 || n * n !== bin.length) continue;
    const originX = origin + cx * chunkSize;
    const originZ = origin + cz * chunkSize;
    out.push(
      physics.addHeightfield({
        nrows: n - 1,
        ncols: n - 1,
        heights: binToHeights(bin, n, hMin, span),
        scale: { x: chunkSize, y: 1, z: chunkSize },
        center: [originX + chunkSize / 2, 0, originZ + chunkSize / 2],
        data: { kind: 'terrain', chunk: key },
      }),
    );
  }
  return out;
};

/** Local xz box of a placement: compiled LOD0 bounds when known, else the manifest footprint. */
const localBox = (placement, bounds) => {
  if (bounds?.min && bounds?.max) {
    const height = Math.min(STRUCTURE_WALL_HEIGHT, bounds.max[1] - bounds.min[1]);
    return {
      cx: (bounds.min[0] + bounds.max[0]) / 2,
      cz: (bounds.min[2] + bounds.max[2]) / 2,
      hx: (bounds.max[0] - bounds.min[0]) / 2,
      hz: (bounds.max[2] - bounds.min[2]) / 2,
      y0: Math.max(0, bounds.min[1]),
      height,
    };
  }
  const [w, d] = placement.footprint || [];
  if (!(w > 0 && d > 0)) return null;
  return { cx: 0, cz: 0, hx: w / 2, hz: d / 2, y0: 0, height: STRUCTURE_WALL_HEIGHT };
};

/**
 * Static yawed wall-mass box per settlement placement (roofs are not colliders). Yaw follows
 * the viewer's `rotation.y = degToRad(facingDeg)`.
 */
export const buildStructureColliders = (physics, manifest, boundsById = {}) => {
  const out = [];
  for (const settlement of manifest?.settlements || []) {
    for (const placement of settlement.placements || []) {
      const box = localBox(placement, boundsById?.[placement.structure]);
      if (!box || !(box.height > 0)) continue;
      const yaw = ((placement.facingDeg || 0) * Math.PI) / 180;
      const [px, py, pz] = placement.position;
      const base = placement.padElevation ?? settlement.padElevation ?? py;
      const cos = Math.cos(yaw);
      const sin = Math.sin(yaw);
      const collider = physics.addStaticBox({
        center: [
          px + box.cx * cos + box.cz * sin,
          base + box.y0 + box.height / 2,
          pz - box.cx * sin + box.cz * cos,
        ],
        half: [box.hx, box.height / 2, box.hz],
        yaw,
        layer: LAYER.STATIC,
        data: { kind: 'structure', alias: placement.alias, structure: placement.structure },
      });
      out.push(collider);
    }
  }
  return out;
};

const hooksOf = (gltf) => {
  if (!gltf) return null;
  if (Array.isArray(gltf.cues) || gltf.colliders || gltf.anchors) return gltf;
  return (
    gltf.parser?.json?.extras?.ashfox?.hooks ||
    gltf.extras?.ashfox?.hooks ||
    gltf.userData?.ashfox?.hooks ||
    gltf.scene?.userData?.ashfox?.hooks ||
    null
  );
};

const readCapsule = (colliders) => {
  const list = Array.isArray(colliders?.colliders) ? colliders.colliders : [];
  const cap = list.find((c) => c?.shape === 'capsule') || null;
  if (!cap) return null;
  const raw = Number(cap.radius) || MOVE_RADIUS_MAX;
  return {
    radius: Math.min(MOVE_RADIUS_MAX, Math.max(MOVE_RADIUS_MIN, raw)),
    height: Number(cap.height) || 2,
    center: Array.isArray(cap.center) ? cap.center.slice() : [0, (Number(cap.height) || 2) / 2, 0],
    rawRadius: raw,
  };
};

const readCue = (cue) => {
  const props = { ...(cue?.props || {}) };
  return {
    id: cue?.id ?? null,
    clip: cue?.clip ?? null,
    from: Number(cue?.from) || 0,
    to: Number(cue?.to) || 0,
    schema: cue?.schema ?? null,
    props,
    reach: Number.isFinite(props.reach) ? props.reach / PIXELS_PER_METRE : null,
  };
};

/**
 * Reads compiled Ashfox hooks from a GLTFLoader result (raw json on `gltf.parser.json`), with
 * fallbacks to userData. The movement capsule radius is clamped because the compiled radius
 * includes weapons; `cue.reach` is converted from pixel units to metres (props stay raw).
 */
export const readHooks = (gltf) => {
  const hooks = hooksOf(gltf);
  const result = { capsule: null, hitzones: [], cues: [], meta: {}, anchors: {} };
  if (!hooks) return result;
  result.capsule = readCapsule(hooks.colliders);
  result.hitzones = Array.isArray(hooks.hitzones) ? hooks.hitzones.slice() : [];
  result.cues = (Array.isArray(hooks.cues) ? hooks.cues : []).map(readCue);
  for (const m of Array.isArray(hooks.meta) ? hooks.meta : []) {
    if (m?.id) result.meta[m.id] = { ...(m.props || {}) };
  }
  for (const a of Array.isArray(hooks.anchors) ? hooks.anchors : []) {
    if (!a?.id) continue;
    result.anchors[a.id] = {
      schema: a.schema ?? null,
      props: { ...(a.props || {}) },
      bone: a.bone ?? a.parent?.id ?? null,
      position: Array.isArray(a.position) ? a.position.slice() : null,
      normal: Array.isArray(a.normal) ? a.normal.slice() : null,
    };
  }
  return result;
};
