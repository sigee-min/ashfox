/**
 * The damp ground beside the water of a regional world: per block column the height of the nearest
 * water and how near it is, from the water meshes of the shown tiles.
 *
 * Owner: three/core. Redone only around the meshes that come and go. A column of water holds its
 * height at full weight, so the texture is also the record of where water is.
 */
import * as THREE from 'three';

import type { AshfoxShoreMap } from './worldTypes';
import { WATER_SKIRT_SPAN_M } from './worldWaterMath';

/** How damp a column is by its distance to water, in blocks: full at the bank, faint three out. */
const REACH = 3;
const BAND: (readonly [number, number, number])[] = [];
for (let dz = -REACH; dz <= REACH; dz += 1) {
  for (let dx = -REACH; dx <= REACH; dx += 1) {
    const d = Math.hypot(dx, dz);
    if (d === 0 || d > REACH) continue;
    const damp = d <= 2 ? 1 - 0.4 * Math.max(0, d - 1) : 0.6 - 0.35 * (d - 2);
    BAND.push([dx, dz, Math.min(254, Math.round(damp * 255))]);
  }
}
const WATER = 255;
/** The map grows in steps of this many columns. */
const STEP = 16;

/** Block columns, the end excluded. */
interface Area {
  readonly x0: number;
  readonly z0: number;
  readonly x1: number;
  readonly z1: number;
}

const grown = (a: Area, by: number): Area => ({
  x0: a.x0 - by,
  z0: a.z0 - by,
  x1: a.x1 + by,
  z1: a.z1 + by,
});

const shared = (a: Area, b: Area): Area => ({
  x0: Math.max(a.x0, b.x0),
  z0: Math.max(a.z0, b.z0),
  x1: Math.min(a.x1, b.x1),
  z1: Math.min(a.z1, b.z1),
});

const covering = (a: Area, b: Area): Area => ({
  x0: Math.min(a.x0, Math.floor(b.x0 / STEP) * STEP),
  z0: Math.min(a.z0, Math.floor(b.z0 / STEP) * STEP),
  x1: Math.max(a.x1, Math.ceil(b.x1 / STEP) * STEP),
  z1: Math.max(a.z1, Math.ceil(b.z1 / STEP) * STEP),
});

/** A swap replaces a tile by those within it, so only the areas that no other one holds count. */
const outermost = (areas: readonly Area[]): Area[] => {
  const kept: Area[] = [];
  const size = (a: Area): number => (a.x1 - a.x0) * (a.z1 - a.z0);
  for (const a of [...areas].sort((x, y) => size(y) - size(x))) {
    const inside = kept.some((k) => k.x0 <= a.x0 && k.z0 <= a.z0 && k.x1 >= a.x1 && k.z1 >= a.z1);
    if (!inside) kept.push(a);
  }
  return kept;
};

export const createRegionalShore = (block: number, [low, high]: readonly [number, number]) => {
  const areas = new Map<THREE.Mesh, Area>();
  const corners = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] as const;
  const face = new THREE.Triangle();
  const up = new THREE.Vector3();
  const span = Math.max(1, high - low);
  let held: Area = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity };
  let uploaded = false;
  const textureOf = (data: Uint8Array, width: number, height: number): THREE.DataTexture => {
    const texture = new THREE.DataTexture(data, width, height);
    texture.onUpdate = () => void (uploaded = true);
    texture.needsUpdate = true;
    uploaded = false;
    return texture;
  };
  const map: AshfoxShoreMap = {
    texture: textureOf(new Uint8Array(4), 1, 1),
    bounds: new THREE.Vector4(),
    range: new THREE.Vector4(low, span, 0, 0),
  };

  const areaOf = (mesh: THREE.Mesh): Area => {
    mesh.updateWorldMatrix(true, false);
    mesh.geometry.boundingBox ?? mesh.geometry.computeBoundingBox();
    const { min, max } = mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
    return {
      x0: Math.floor(min.x / block),
      z0: Math.floor(min.z / block),
      x1: Math.ceil(max.x / block),
      z1: Math.ceil(max.z / block),
    };
  };

  /** Offset of a column in the texture. */
  const at = (x: number, z: number): number =>
    ((z - held.z0) * (held.x1 - held.x0) + x - held.x0) * 4;

  /** Where the face in `corners` starts and ends along the line at `z`. */
  const crossing = (z: number): readonly [number, number] => {
    let [from, to] = [Infinity, -Infinity];
    corners.forEach((p, i) => {
      const q = corners[(i + 1) % 3]!;
      if (p.z <= z === q.z <= z) return;
      const x = p.x + ((z - p.z) * (q.x - p.x)) / (q.z - p.z);
      [from, to] = [Math.min(from, x), Math.max(to, x)];
    });
    return [from, to];
  };

  /** Writes the columns of `within` whose middle lies under a level face of the mesh. */
  const stamp = (data: Uint8Array, mesh: THREE.Mesh, within: Area): void => {
    const position = mesh.geometry.getAttribute('position');
    const index = mesh.geometry.index;
    const count = index ? index.count : position.count;
    for (let first = 0; first + 2 < count; first += 3) {
      corners.forEach((corner, i) => {
        corner
          .fromBufferAttribute(position, index ? index.getX(first + i) : first + i)
          .applyMatrix4(mesh.matrixWorld);
      });
      const [a, b, c] = corners;
      if (Math.abs(face.set(a, b, c).getNormal(up).y) < 0.75) continue;
      if (Math.max(a.x, b.x, c.x) - Math.min(a.x, b.x, c.x) > WATER_SKIRT_SPAN_M) continue;
      if (Math.max(a.z, b.z, c.z) - Math.min(a.z, b.z, c.z) > WATER_SKIRT_SPAN_M) continue;
      const q = Math.round(
        THREE.MathUtils.clamp(((a.y + b.y + c.y) / 3 - low) / span, 0, 1) * 65535,
      );
      const z1 = Math.min(within.z1, Math.floor(Math.max(a.z, b.z, c.z) / block - 0.5) + 1);
      const z0 = Math.max(within.z0, Math.ceil(Math.min(a.z, b.z, c.z) / block - 0.5));
      for (let z = z0; z < z1; z += 1) {
        const [from, to] = crossing((z + 0.5) * block);
        const x1 = Math.min(within.x1, Math.floor(to / block - 0.5) + 1);
        const x0 = Math.max(within.x0, Math.ceil(from / block - 0.5));
        for (let x = x0, o = at(x0, z); x < x1; x += 1, o += 4) {
          if (data[o + 2] === WATER && data[o]! * 256 + data[o + 1]! >= q) continue;
          data[o] = q >> 8;
          data[o + 1] = q & 255;
          data[o + 2] = WATER;
        }
      }
    }
  };

  /** Damps the dry columns of `damp` from the banks of the water within reach of it. */
  const spread = (data: Uint8Array, damp: Area): void => {
    const row = (held.x1 - held.x0) * 4;
    const from = shared(grown(damp, REACH), held);
    for (let z = from.z0; z < from.z1; z += 1) {
      for (let x = from.x0, o = at(x, z); x < from.x1; x += 1, o += 4) {
        if (data[o + 2] !== WATER) continue;
        // Only a bank reaches dry ground: water with water on all four sides is skipped.
        const enclosed =
          x > held.x0 &&
          x < held.x1 - 1 &&
          z > held.z0 &&
          z < held.z1 - 1 &&
          data[o - 2] === WATER &&
          data[o + 6] === WATER &&
          data[o - row + 2] === WATER &&
          data[o + row + 2] === WATER;
        if (enclosed) continue;
        const height = data[o]! * 256 + data[o + 1]!;
        for (const [dx, dz, weight] of BAND) {
          const [bx, bz] = [x + dx, z + dz];
          if (bx < damp.x0 || bx >= damp.x1 || bz < damp.z0 || bz >= damp.z1) continue;
          const t = o + dz * row + dx * 4;
          const kept = data[t + 2]!;
          if (kept > weight || (kept === weight && data[t]! * 256 + data[t + 1]! >= height)) {
            continue;
          }
          data[t] = data[o]!;
          data[t + 1] = data[o + 1]!;
          data[t + 2] = weight;
        }
      }
    }
  };

  /** Redoes the water of the columns in `changed` and the damp ground around them. */
  const redo = (changed: Area): void => {
    const data = map.texture.image.data as Uint8Array;
    const water = shared(changed, held);
    for (let z = water.z0; z < water.z1; z += 1) data.fill(0, at(water.x0, z), at(water.x1, z));
    for (const [mesh, area] of areas) {
      const within = shared(area, water);
      if (within.x0 < within.x1 && within.z0 < within.z1) stamp(data, mesh, within);
    }
    const damp = shared(grown(water, REACH), held);
    for (let z = damp.z0; z < damp.z1; z += 1) {
      for (let o = at(damp.x0, z), end = at(damp.x1, z); o < end; o += 4) {
        if (data[o + 2] !== WATER) data[o] = data[o + 1] = data[o + 2] = 0;
      }
    }
    spread(data, damp);
    if (!uploaded) return;
    for (let z = damp.z0; z < damp.z1; z += 1) {
      map.texture.addUpdateRange(at(damp.x0, z), (damp.x1 - damp.x0) * 4);
    }
    map.texture.needsUpdate = true;
  };

  return {
    map,
    /** Follows the water meshes that are shown; answers whether anything changed. */
    sync(meshes: ReadonlySet<THREE.Mesh>): boolean {
      const changed: Area[] = [];
      for (const [mesh, area] of areas) {
        if (meshes.has(mesh)) continue;
        areas.delete(mesh);
        changed.push(area);
      }
      let needed = held;
      for (const mesh of meshes) {
        if (areas.has(mesh)) continue;
        const area = areaOf(mesh);
        areas.set(mesh, area);
        changed.push(area);
        needed = covering(needed, grown(area, REACH));
      }
      if (changed.length === 0) return false;
      map.range.z = areas.size > 0 ? 1 : 0;
      const resized =
        needed.x0 !== held.x0 ||
        needed.z0 !== held.z0 ||
        needed.x1 !== held.x1 ||
        needed.z1 !== held.z1;
      if (resized) {
        held = needed;
        const [width, height] = [held.x1 - held.x0, held.z1 - held.z0];
        map.texture.dispose();
        map.texture = textureOf(new Uint8Array(width * height * 4), width, height);
        map.bounds.set(held.x0 * block, held.z0 * block, 1 / (width * block), 1 / (height * block));
        redo(held);
      } else outermost(changed).forEach(redo);
      return true;
    },
    dispose(): void {
      map.texture.dispose();
      areas.clear();
    },
  };
};
