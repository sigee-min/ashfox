import * as THREE from 'three';
import { LAYER } from './physics.js';

/**
 * Level colliders built from a world manifest, plus the compiled Ashfox hook reader that
 * turns a model GLB's `extras.ashfox.hooks` into game-ready capsule, cue and anchor data.
 */

const PIXELS_PER_METRE = 16;
const MOVE_RADIUS_MIN = 0.28;
const MOVE_RADIUS_MAX = 0.4;
const STRUCTURE_WALL_HEIGHT = 6;

/**
 * One static box per greedy rectangle of equal column tops in each chunk `.height.bin` (keys
 * `"cx_cz"`), decoded with the manifest `heightBin` contract, so the collision surface is the
 * rendered voxel steps. Each box runs from the column top down to the decode floor.
 */
export const buildTerrainColliders = (physics, manifest, heightBins) => {
  const out = [];
  if (!manifest || !heightBins) return out;
  const fmt = manifest.heightBin;
  if (!fmt || fmt.layout !== 'column_top_u16') {
    throw new Error('world manifest has no column_top_u16 heightBin contract; recompile the world');
  }
  const n = fmt.samplesPerAxis;
  const step = fmt.spacing;
  const origin = -manifest.size / 2;
  const span = fmt.decodeMax - fmt.decodeMin;
  const floor = fmt.decodeMin - 1;
  for (const [key, bin] of heightBins) {
    const [cx, cz] = String(key).split('_').map(Number);
    if (bin.length !== n * n)
      throw new Error(`height bin ${key} has ${bin.length} samples, expected ${n * n}`);
    const ox = origin + cx * manifest.chunkSize;
    const oz = origin + cz * manifest.chunkSize;
    const used = new Uint8Array(n * n);
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        if (used[z * n + x]) continue;
        const v = bin[z * n + x];
        let w = 1;
        while (x + w < n && !used[z * n + x + w] && bin[z * n + x + w] === v) w++;
        let d = 1;
        const rowMatches = (r) => {
          for (let i = 0; i < w; i++)
            if (used[r * n + x + i] || bin[r * n + x + i] !== v) return false;
          return true;
        };
        while (z + d < n && rowMatches(z + d)) d++;
        for (let r = z; r < z + d; r++) used.fill(1, r * n + x, r * n + x + w);
        const top = fmt.decodeMin + (v / 65535) * span;
        out.push(
          physics.addStaticBox({
            center: [ox + (x + w / 2) * step, (top + floor) / 2, oz + (z + d / 2) * step],
            half: [(w * step) / 2, (top - floor) / 2, (d * step) / 2],
            layer: LAYER.TERRAIN,
            data: { kind: 'terrain', chunk: key },
          }),
        );
      }
    }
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

/** World centre of local (x, z) under the viewer's `rotation.y = yaw` about the placement. */
const placeXZ = (px, pz, x, z, cos, sin) => [px + x * cos + z * sin, pz - x * sin + z * cos];

/**
 * The compiled `.structure.json` colliders (`PlayableStructureMeta.colliders`: local AABBs in
 * blocks, x/z centred, y from the pad) as static yawed boxes at one placement.
 */
const addCompiledColliders = (physics, placement, base, meta, out) => {
  const yaw = ((placement.facingDeg || 0) * Math.PI) / 180;
  const [cos, sin] = [Math.cos(yaw), Math.sin(yaw)];
  const unit = meta.unitsPerBlock || 1;
  for (const c of meta.colliders || []) {
    const [cx, cz] = placeXZ(
      placement.position[0],
      placement.position[2],
      ((c.from[0] + c.to[0]) / 2) * unit,
      ((c.from[2] + c.to[2]) / 2) * unit,
      cos,
      sin,
    );
    const half = [0, 1, 2].map((a) => ((c.to[a] - c.from[a]) / 2) * unit);
    if (!(half[0] > 0 && half[1] > 0 && half[2] > 0)) continue;
    out.push(
      physics.addStaticBox({
        center: [cx, base + ((c.from[1] + c.to[1]) / 2) * unit, cz],
        half,
        yaw,
        layer: LAYER.STATIC,
        data: {
          kind: 'structure',
          alias: placement.alias,
          structure: placement.structure,
          material: c.material,
        },
      }),
    );
  }
};

/**
 * Static colliders per settlement placement. A structure whose compiled `.structure.json` is
 * known (`playableById`) collides exactly as compiled: walls, stairs, floors and roofs, with
 * doors and interiors open. Without it the placement gets one yawed wall-mass box from its
 * bounds; those structure ids are reported on the result's `boundsOnly` list, never silently.
 */
export const buildStructureColliders = (physics, manifest, boundsById = {}, playableById = {}) => {
  const out = [];
  const boundsOnly = new Set();
  for (const settlement of manifest?.settlements || []) {
    for (const placement of settlement.placements || []) {
      const [px, py, pz] = placement.position;
      const base = placement.padElevation ?? settlement.padElevation ?? py;
      const meta = playableById?.[placement.structure];
      if (meta?.colliders) {
        addCompiledColliders(physics, placement, base, meta, out);
        continue;
      }
      const box = localBox(placement, boundsById?.[placement.structure]);
      if (!box || !(box.height > 0)) continue;
      boundsOnly.add(placement.structure);
      const yaw = ((placement.facingDeg || 0) * Math.PI) / 180;
      const [cx, cz] = placeXZ(px, pz, box.cx, box.cz, Math.cos(yaw), Math.sin(yaw));
      const collider = physics.addStaticBox({
        center: [cx, base + box.y0 + box.height / 2, cz],
        half: [box.hx, box.height / 2, box.hz],
        yaw,
        layer: LAYER.STATIC,
        data: { kind: 'structure', alias: placement.alias, structure: placement.structure },
      });
      out.push(collider);
    }
  }
  out.boundsOnly = [...boundsOnly];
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

const LOD0_RE = /(?:^|_)LOD0$/i;

const findLod0 = (root) => {
  let found = null;
  root.traverse((o) => {
    if (!found && LOD0_RE.test(o.name || '')) found = o;
  });
  return found;
};

/** Mesh bounds expressed in `frame`'s local space (frame transform excluded). */
const localBounds = (subject, frame) => {
  const inv = new THREE.Matrix4().copy(frame.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const part = new THREE.Box3();
  const box = new THREE.Box3();
  subject.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    let local = null;
    if (o.isInstancedMesh) {
      if (!o.boundingBox) o.computeBoundingBox?.();
      local = o.boundingBox;
    } else {
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      local = o.geometry.boundingBox;
    }
    if (!local || local.isEmpty()) return;
    rel.multiplyMatrices(inv, o.matrixWorld);
    box.union(part.copy(local).applyMatrix4(rel));
  });
  return box;
};

const structureByAlias = (manifest) => {
  const byAlias = new Map();
  for (const s of manifest?.settlements || []) {
    for (const p of s.placements || []) byAlias.set(p.alias, p.structure);
  }
  return byAlias;
};

/**
 * Local (south-facing, pad-origin) AABB per structure id, measured from the world root's
 * placed clones (`settlement_structures/structure_<alias>`), LOD0 subtree when present.
 */
export const measureStructureBounds = (root, manifest) => {
  const out = {};
  const group = root?.getObjectByName?.('settlement_structures');
  if (!group) return out;
  const byAlias = structureByAlias(manifest);
  group.updateMatrixWorld(true);
  for (const clone of group.children) {
    const alias = clone.userData?.placement ?? String(clone.name).replace(/^structure_/, '');
    const id = byAlias.get(alias);
    if (!id || out[id]) continue;
    const box = localBounds(findLod0(clone) || clone, clone);
    if (!box.isEmpty()) out[id] = { min: box.min.toArray(), max: box.max.toArray() };
  }
  return out;
};

/** Compiled `.structure.json` per structure id, from the placed clones' `userData.playable`. */
export const collectStructurePlayable = (root, manifest) => {
  const out = {};
  const group = root?.getObjectByName?.('settlement_structures');
  if (!group) return out;
  const byAlias = structureByAlias(manifest);
  for (const clone of group.children) {
    const alias = clone.userData?.placement ?? String(clone.name).replace(/^structure_/, '');
    const id = byAlias.get(alias);
    if (id && !out[id] && clone.userData?.playable) out[id] = clone.userData.playable;
  }
  return out;
};
