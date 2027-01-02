/** Visible regional water, one unfiltered column per lattice square at each tile's own level. */
import * as THREE from 'three';
import type { RegionalTileRecord, RegionalWater } from '../../spec/regionalIndex';
import { WATER_BODY_KINDS, WORLD_WATER_DEFAULT_SETTINGS } from '../../spec/water';
import type { AshfoxShoreMap } from './worldTypes';

type ShoreTile = Pick<RegionalTileRecord, 'x' | 'z' | 'level'>;
const SHORE_WIDTH = 2048;

// The water writer shares vertices between adjacent squares. Both triangles
// yield the same half-block tick and body, even on a coarse tile.
function shoreColumns(mesh: THREE.Mesh, tile: ShoreTile, block: number, side: number) {
  mesh.updateWorldMatrix(true, false);
  const { geometry, matrixWorld } = mesh;
  const position = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv1');
  const index = geometry.index!;
  const page = new Float32Array(side * side);
  const bounds = new THREE.Box2();
  const step = block * 2 ** tile.level;
  const point = new THREE.Vector3();
  const center = new THREE.Vector3();
  for (let first = 0; first < index.count; first += 3) {
    center.set(0, 0, 0);
    let low = Infinity,
      high = -Infinity;
    for (let j = 0; j < 3; j++) {
      point.fromBufferAttribute(position, index.getX(first + j)).applyMatrix4(matrixWorld);
      center.add(point);
      low = Math.min(low, point.y);
      high = Math.max(high, point.y);
    }
    if (low !== high) continue;
    const x = Math.floor(center.x / (3 * step)) - tile.x * side;
    const z = Math.floor(center.z / (3 * step)) - tile.z * side;
    if (x < 0 || z < 0 || x >= side || z >= side) continue;
    const span = 2 ** tile.level;
    const bx = (tile.x * side + x) * span,
      bz = (tile.z * side + z) * span;
    bounds.min.x = Math.min(bounds.min.x, bx);
    bounds.min.y = Math.min(bounds.min.y, bz);
    bounds.max.x = Math.max(bounds.max.x, bx + span);
    bounds.max.y = Math.max(bounds.max.y, bz + span);
    const slot = Math.round(uv.getY(index.getX(first)) * 255);
    const column = Math.round((low * 2) / block) * 16 + slot + 1;
    const at = z * side + x;
    if (!page[at] || column > page[at]!) page[at] = column;
  }
  return { columns: page, bounds };
}

/** The shore uniforms every wet material of one atmosphere shares; dry until a world gives its map. */
export function createShoreUniforms() {
  const empty = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  empty.needsUpdate = true;
  const dry = new THREE.Vector4(0, 1, 0, 0);
  let clock: AshfoxShoreMap['clock'] | undefined;
  const uniforms = {
    uAshfoxShoreMap: { value: empty },
    uAshfoxShoreWaves: { value: WATER_BODY_KINDS.map(() => new THREE.Vector4()) },
    uAshfoxShoreTime: {
      get value() {
        return clock?.value ?? 0;
      },
    },
    uAshfoxShoreGrid: { value: dry.clone() },
  };
  return {
    uniforms,
    set(map: AshfoxShoreMap) {
      clock = map.clock;
      uniforms.uAshfoxShoreWaves.value = map.waves;
      uniforms.uAshfoxShoreMap.value = map.texture;
      uniforms.uAshfoxShoreGrid.value.copy(map.grid);
    },
    /** The world that gave the map is gone. */
    clear() {
      uniforms.uAshfoxShoreMap.value = empty;
      uniforms.uAshfoxShoreGrid.value.copy(dry);
    },
    dispose: () => empty.dispose(),
  };
}

type ShorePage = { tile: ShoreTile } & ReturnType<typeof shoreColumns>;

/** A hashed directory, the covered bounds, then four columns per texel for each visible page. */
function packShorePages(pages: ReadonlyMap<unknown, ShorePage>, block: number, side: number) {
  const entries = pages.size ? THREE.MathUtils.ceilPowerOfTwo(2 * pages.size) : 0;
  const stride = Math.ceil((side * side) / 4);
  const width = pages.size ? SHORE_WIDTH : 1;
  const rows = Math.max(1, Math.ceil((entries + 1 + pages.size * stride) / width));
  if (rows > SHORE_WIDTH) throw new RangeError('Visible shore exceeds the water page limit');
  const data = new Float32Array(rows * width * 4);
  const extent = new THREE.Box2();
  let start = entries + 1,
    levels = 0;
  for (const {
    tile: { x, z, level },
    columns,
    bounds,
  } of pages.values()) {
    extent.union(bounds);
    let at = (Math.imul(x, 73856093) ^ Math.imul(z, 19349663) ^ level) & (entries - 1);
    while (data[at * 4 + 3]) at = (at + 1) & (entries - 1);
    data.set([x, z, level, start], at * 4);
    data.set(columns, start * 4);
    start += stride;
    levels = Math.max(levels, level + 1);
  }
  if (pages.size)
    data.set([extent.min.x - 1, extent.min.y - 1, extent.max.x + 1, extent.max.y + 1], entries * 4);
  return { data, width, rows, grid: [side, block, entries, levels] as const };
}

export function createRegionalShore(
  block: number,
  side: number,
  bodies: readonly RegionalWater[],
  clock: AshfoxShoreMap['clock'],
) {
  const pages = new Map<THREE.Mesh, ShorePage>();
  const map: AshfoxShoreMap = {
    texture: new THREE.DataTexture(new Uint8Array(4), 1, 1),
    grid: new THREE.Vector4(),
    clock,
    waves: WATER_BODY_KINDS.map((_, i) => {
      const b = bodies[i];
      return b
        ? new THREE.Vector4(
            b.waveLengthM,
            b.waveAmplitudeM,
            b.waveClock ?? WORLD_WATER_DEFAULT_SETTINGS.flowSpeed,
            0,
          )
        : new THREE.Vector4();
    }),
  };
  map.texture.needsUpdate = true;
  function sync(visible: ReadonlyMap<THREE.Mesh, ShoreTile>) {
    let changed = false;
    for (const mesh of pages.keys()) if (!visible.has(mesh)) changed = pages.delete(mesh);
    for (const [mesh, tile] of visible) {
      if (pages.has(mesh)) continue;
      pages.set(mesh, { tile, ...shoreColumns(mesh, tile, block, side) });
      changed = true;
    }
    if (!changed) return false;
    const { data, width, rows, grid } = packShorePages(pages, block, side);
    map.texture.dispose();
    map.texture = new THREE.DataTexture(data, width, rows, THREE.RGBAFormat, THREE.FloatType);
    map.texture.needsUpdate = true;
    map.grid.set(...grid);
    return true;
  }
  return {
    map,
    sync,
    dispose() {
      pages.clear();
      map.texture.dispose();
    },
  };
}
