/**
 * Exports pure 1 m canonical voxel ray bricks from `ChunkVoxelVolume` for WebGL2 DDA tracing.
 * Zero subvoxels: solid geometry comes solely from `vol.layers`, plus 1 m emitter footprints.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  VOXEL_RAY_BRICK_SIZE,
  VOXEL_RAY_EMISSIVE_SCALE,
  VOXEL_RAY_EMITTER_MAX_RADIUS_M,
  createVoxelRayBrick,
  voxelGiBrickKey,
  voxelRayBrickCoord,
  voxelRayCellIndex,
  type VoxelRayBrick,
} from '../../../../../../library/sdk/spec/voxelGi';
import { parseHexRgbBytes } from '../../../../textures/color';
import { SRGB_BYTE_TO_LINEAR } from '../../../../textures/colorSpace';
import { sourceTable } from './surfaceRegistry';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import { isActiveSeedLight } from './worldEmission';

const BYTE = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
const EM_BYTE = (v: number): number => BYTE(v / VOXEL_RAY_EMISSIVE_SCALE);
const RAD_BYTE = (r: number): number => BYTE(r / VOXEL_RAY_EMITTER_MAX_RADIUS_M);

const LANTERN_EXTENT_M = 0.22;
const WINDOW_EXTENT_M = 0.65;

interface MutableRayBrick {
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  flags: number;
  readonly albedoOcc: Uint8Array;
  readonly emissiveRad: Uint8Array;
}

const getOrCreateBrick = (
  map: Map<string, MutableRayBrick>,
  bx: number,
  by: number,
  bz: number,
): MutableRayBrick => {
  const key = voxelGiBrickKey(bx, by, bz);
  let brick = map.get(key);
  if (!brick) {
    const base = createVoxelRayBrick(bx, by, bz);
    brick = { ...base };
    map.set(key, brick);
  }
  return brick;
};

const mod8 = (c: number): number =>
  ((c % VOXEL_RAY_BRICK_SIZE) + VOXEL_RAY_BRICK_SIZE) % VOXEL_RAY_BRICK_SIZE;

const layerLinearAlbedo = (table: ReturnType<typeof sourceTable>): Float32Array => {
  const lut = new Float32Array(table.albedo.length * 3);
  for (let i = 0; i < table.albedo.length; i += 1) {
    const rgb = table.albedo[i]!;
    lut[i * 3] = SRGB_BYTE_TO_LINEAR[rgb[0]!]!;
    lut[i * 3 + 1] = SRGB_BYTE_TO_LINEAR[rgb[1]!]!;
    lut[i * 3 + 2] = SRGB_BYTE_TO_LINEAR[rgb[2]!]!;
  }
  return lut;
};

const layerEmissiveMap = (
  table: ReturnType<typeof sourceTable>,
): Map<number, readonly [number, number, number]> => {
  const out = new Map<number, readonly [number, number, number]>();
  for (const em of table.emissiveLayers) {
    out.set(em.layer, [
      em.rgb[0] * em.intensity,
      em.rgb[1] * em.intensity,
      em.rgb[2] * em.intensity,
    ]);
  }
  return out;
};

const writeSolidCell = (
  bricks: Map<string, MutableRayBrick>,
  wx: number,
  wy: number,
  wz: number,
  r: number,
  g: number,
  b: number,
  em: readonly [number, number, number] | undefined,
  extentM: number,
): void => {
  const brick = getOrCreateBrick(
    bricks,
    voxelRayBrickCoord(wx),
    voxelRayBrickCoord(wy),
    voxelRayBrickCoord(wz),
  );
  const off = voxelRayCellIndex(mod8(wx), mod8(wy), mod8(wz)) * 4;
  brick.albedoOcc[off] = BYTE(r);
  brick.albedoOcc[off + 1] = BYTE(g);
  brick.albedoOcc[off + 2] = BYTE(b);
  brick.albedoOcc[off + 3] = 255;
  brick.flags |= 1;
  if (em && (em[0] > 0 || em[1] > 0 || em[2] > 0)) {
    brick.emissiveRad[off] = Math.max(brick.emissiveRad[off]!, EM_BYTE(em[0]));
    brick.emissiveRad[off + 1] = Math.max(brick.emissiveRad[off + 1]!, EM_BYTE(em[1]));
    brick.emissiveRad[off + 2] = Math.max(brick.emissiveRad[off + 2]!, EM_BYTE(em[2]));
    brick.emissiveRad[off + 3] = Math.max(brick.emissiveRad[off + 3]!, RAD_BYTE(extentM));
    brick.flags |= 2;
  }
};

const writeEmitterFootprint = (
  bricks: Map<string, MutableRayBrick>,
  wx: number,
  wy: number,
  wz: number,
  r: number,
  g: number,
  b: number,
  extentM: number,
): void => {
  const brick = getOrCreateBrick(
    bricks,
    voxelRayBrickCoord(wx),
    voxelRayBrickCoord(wy),
    voxelRayBrickCoord(wz),
  );
  const off = voxelRayCellIndex(mod8(wx), mod8(wy), mod8(wz)) * 4;
  brick.emissiveRad[off] = Math.max(brick.emissiveRad[off]!, EM_BYTE(r));
  brick.emissiveRad[off + 1] = Math.max(brick.emissiveRad[off + 1]!, EM_BYTE(g));
  brick.emissiveRad[off + 2] = Math.max(brick.emissiveRad[off + 2]!, EM_BYTE(b));
  brick.emissiveRad[off + 3] = Math.max(brick.emissiveRad[off + 3]!, RAD_BYTE(extentM));
  brick.flags |= 2;
};

interface ChunkRayGridExport {
  readonly minBy: number;
  readonly maxBy: number;
  readonly bricks: readonly VoxelRayBrick[];
}

const seedVolumeSolidAndEmitters = (
  bricks: Map<string, MutableRayBrick>,
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  lut: Float32Array,
  emMap: ReadonlyMap<number, readonly [number, number, number]>,
  originX: number,
  originZ: number,
  minY: number,
): void => {
  const fallbackEm = product.look.blockLightRgb;
  const maxX = Math.floor(originX + vol.n * vol.stepM);
  const maxZ = Math.floor(originZ + vol.n * vol.stepM);
  for (let cz = 0; cz < vol.n; cz += 1) {
    const wz = Math.floor(originZ + cz * vol.stepM);
    if (wz >= maxZ) continue;
    for (let cx = 0; cx < vol.n; cx += 1) {
      const wx = Math.floor(originX + cx * vol.stepM);
      if (wx >= maxX) continue;
      const base = ((cz + 1) * vol.stride + (cx + 1)) * vol.height;
      for (let ly = 0; ly < vol.height; ly += 1) {
        const idx = base + ly;
        const code = vol.layers[idx]!;
        if (code === 0) continue;
        const layer = code - 1;
        const wy = Math.floor(minY + ly * vol.stepY);
        const isEm = vol.lightEmitters.has(idx);
        const em = emMap.get(layer) ?? (isEm ? fallbackEm : undefined);
        writeSolidCell(
          bricks,
          wx,
          wy,
          wz,
          lut[layer * 3]!,
          lut[layer * 3 + 1]!,
          lut[layer * 3 + 2]!,
          em,
          isEm ? LANTERN_EXTENT_M : 0,
        );
      }
    }
  }
};

const seedWindowAndLampFootprints = (
  bricks: Map<string, MutableRayBrick>,
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  originX: number,
  originZ: number,
  minY: number,
): void => {
  const spanM = vol.n * vol.stepM;
  const maxX = originX + spanM;
  const maxZ = originZ + spanM;
  const topY = minY + vol.height * vol.stepY;
  const winEm = product.look.blockLightRgb;
  const winGain = Math.max(0.45, product.look.nightEmissiveGain);
  for (let i = 0; i < vol.subVoxels.length; i += 1) {
    const sv = vol.subVoxels[i]!;
    if (sv.kind !== 'pane' && sv.kind !== 'lantern') continue;
    const wx = Math.floor(originX + sv.x * vol.stepM);
    const wy = Math.floor(minY + sv.y * vol.stepY);
    const wz = Math.floor(originZ + sv.z * vol.stepM);
    const extent = sv.kind === 'pane' ? WINDOW_EXTENT_M : LANTERN_EXTENT_M;
    writeEmitterFootprint(
      bricks,
      wx,
      wy,
      wz,
      winEm[0] * winGain,
      winEm[1] * winGain,
      winEm[2] * winGain,
      extent,
    );
  }
  const st = product.worldState;
  const lists = [st.nightLights, st.interiorLights ?? [], st.subterraneanLights ?? []];
  for (const list of lists) {
    for (const light of list) {
      if (!isActiveSeedLight(light)) continue;
      const [lx, ly, lz] = light.position;
      if (lx < originX || lx >= maxX || lz < originZ || lz >= maxZ || ly < minY || ly >= topY) {
        continue;
      }
      const rgb = parseHexRgbBytes(light.color);
      if (!rgb) continue;
      const gain = Math.min(VOXEL_RAY_EMISSIVE_SCALE, Math.max(0, light.intensity));
      writeEmitterFootprint(
        bricks,
        Math.floor(lx),
        Math.floor(ly),
        Math.floor(lz),
        SRGB_BYTE_TO_LINEAR[rgb[0]]! * gain,
        SRGB_BYTE_TO_LINEAR[rgb[1]]! * gain,
        SRGB_BYTE_TO_LINEAR[rgb[2]]! * gain,
        LANTERN_EXTENT_M,
      );
    }
  }
};

/** Extracts deterministic, sparse, pure 1 m bricks from one canonical chunk voxel volume. */
export const extractChunkRayBricks = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
): ChunkRayGridExport => {
  const table = sourceTable(product);
  const lut = layerLinearAlbedo(table);
  const emMap = layerEmissiveMap(table);
  const bricks = new Map<string, MutableRayBrick>();
  const originX = Math.floor(vol.originX);
  const originZ = Math.floor(vol.originZ);
  const minY = Math.floor(vol.minY);
  const maxY = Math.floor(vol.minY + vol.height * vol.stepY - 1e-6);
  const minBy = voxelRayBrickCoord(minY);
  const maxBy = Math.max(minBy, voxelRayBrickCoord(maxY));
  seedVolumeSolidAndEmitters(bricks, vol, product, lut, emMap, originX, originZ, minY);
  seedWindowAndLampFootprints(bricks, vol, product, originX, originZ, minY);
  const out = [...bricks.values()].sort((a, b) => a.by - b.by || a.bz - b.bz || a.bx - b.bx);
  return { minBy, maxBy, bricks: out };
};
