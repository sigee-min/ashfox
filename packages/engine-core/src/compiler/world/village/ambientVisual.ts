import { round2 } from '@ashfox/internal-contracts';
import { tagMatcher } from '../../assets/tagQuery';
import { WORLD_AMBIENT_TUNING } from '../../../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../../../packages/library/sdk/spec/worldManifest';
import type { Vec3 } from '../../../model/identity';
import type { IntVec3 } from '../../../project/structure/contract';
import type { PlayableLight } from '../../structure/contract';
import { structureFrameOffset, voxelAt } from '../../structure/spatial';
import type { AmbientAreaKind, AmbientAreaRule, ResolvedWorldAmbient } from '../ambientDesign';
import {
  type WorldCompiledPoi,
  type WorldCompiledSettlement,
  type WorldHeightfield,
  type WorldScatterInstance,
  type WorldStructureRef,
} from '../contract';
import type { WorldLightEnclosure } from '../contractWorldEnv';
import { placementWorldPoint } from '../footprint';
import { resolveTreeAsset } from '../treeCatalog';
import { worldChunkIndex, worldChunkOrigin, worldGridIndex } from '../walkability';
import {
  addBoundsPoint,
  capEmittersPerChunk,
  chunkKey,
  compareByPresetAnchor,
  forEachScatterPose,
  propOffsetWorld,
  roundPoint,
  type BoundsDraft,
  type LitBuilding,
  type PropPose,
} from './ambientShared';

export interface AmbientCollectContext {
  readonly ambient: ResolvedWorldAmbient;
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly pois: readonly WorldCompiledPoi[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>;
  readonly sunlitRooms: readonly WorldLightEnclosure[];
}

type Grid = NonNullable<WorldStructureRef['grid']>;
type Vent = { readonly at: Vec3; readonly radius: number };

const FIRE_SPACING_M = 2;
const FLUE_CLEARANCE_M = 0.2;
// Keep regional effects at a stable density as terrain streaming chunks get smaller.
const MIN_AREA_SIZE_M = 64;
const SAMPLES_PER_AXIS = 8;

const columnTop = (grid: Grid, x: number, z: number): number => {
  let y = grid.size[1] - 1;
  while (y >= 0 && voxelAt(grid, x, y, z) < 1) y -= 1;
  return y;
};

const chimneyVent = (grid: Grid, [tx, ty, tz]: IntVec3): Vent => {
  const span = (dx: number, dz: number): number => {
    let n = 0;
    while (n < 3 && voxelAt(grid, tx + dx * (n + 1), ty, tz + dz * (n + 1)) > 0) n += 1;
    return n;
  };
  const [west, east, north, south] = [span(-1, 0), span(1, 0), span(0, -1), span(0, 1)];
  let top = ty;
  for (let x = tx - west; x <= tx + east; x += 1) {
    for (let z = tz - north; z <= tz + south; z += 1) top = Math.max(top, columnTop(grid, x, z));
  }
  const [ox, oy, oz] = structureFrameOffset(grid);
  return {
    at: [
      tx + (east - west + 1) * 0.5 + ox,
      top + 1 + FLUE_CLEARANCE_M + oy,
      tz + (south - north + 1) * 0.5 + oz,
    ],
    radius: Math.min(west + east + 1, north + south + 1) * 0.35,
  };
};

const buildingVents = ({ grid }: LitBuilding, fires: readonly PlayableLight[]): readonly Vent[] => {
  if (!fires.length) return [];
  if (grid.chimneyTops) return grid.chimneyTops.map((top) => chimneyVent(grid, top));
  const [ox, oy, oz] = structureFrameOffset(grid);
  const vents: Vent[] = [];
  for (const { position: at } of fires) {
    if (columnTop(grid, Math.floor(at[0] - ox), Math.floor(at[2] - oz)) > Math.floor(at[1] - oy))
      continue;
    if (vents.some((v) => Math.hypot(v.at[0] - at[0], v.at[2] - at[2]) < FIRE_SPACING_M)) continue;
    vents.push({ at: [at[0], at[1] + 0.4, at[2]], radius: 0.35 });
  }
  return vents;
};

const collectPropEmitters = (
  prop: PropPose,
  key: string,
  lightRef: string | undefined,
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
  allowSmoke = false,
): void => {
  for (const { preset, offset } of ambient.propRules[prop.asset] ?? []) {
    const spec = ambient.presets[preset];
    if (!allowSmoke && spec.requiresRadius) continue;
    const point = {
      shape: 'point' as const,
      position: roundPoint(propOffsetWorld(prop, offset)),
      rateScale: 1,
      seed: spec.requiresRadius ? `smoke_${key}` : `prop_${key}_${preset}`,
      stageMask: spec.stageMask,
      ...(lightRef && spec.attachLight ? { lightRef } : {}),
      preset,
    };
    out.push(spec.requiresRadius ? { ...point, radius: 0.35 } : point);
  }
};

type AreaGroup = { readonly rule: AmbientAreaRule; seed: string };
type AreaCell = {
  readonly cx: number;
  readonly cz: number;
  readonly wx: number;
  readonly h: number;
  readonly wz: number;
};

const MIN_COMPONENT_FILL = 0.6;

const buildCellsDraft = (cells: readonly AreaCell[]): BoundsDraft => {
  const b: BoundsDraft = {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
    count: cells.length,
  };
  for (const c of cells) {
    b.minX = Math.min(b.minX, c.wx);
    b.minY = Math.min(b.minY, c.h);
    b.minZ = Math.min(b.minZ, c.wz);
    b.maxX = Math.max(b.maxX, c.wx);
    b.maxY = Math.max(b.maxY, c.h);
    b.maxZ = Math.max(b.maxZ, c.wz);
  }
  return b;
};

const cellBounds = (cells: readonly AreaCell[]): readonly [number, number, number, number] => {
  let minX = SAMPLES_PER_AXIS;
  let maxX = -1;
  let minZ = SAMPLES_PER_AXIS;
  let maxZ = -1;
  for (const c of cells) {
    if (c.cx < minX) minX = c.cx;
    if (c.cx > maxX) maxX = c.cx;
    if (c.cz < minZ) minZ = c.cz;
    if (c.cz > maxZ) maxZ = c.cz;
  }
  return [minX, maxX, minZ, maxZ];
};

const splitSparseComponent = (
  cells: readonly AreaCell[],
  minCells: number,
  out: BoundsDraft[],
): void => {
  if (cells.length < minCells) return;
  const [minX, maxX, minZ, maxZ] = cellBounds(cells);
  const spanX = maxX - minX + 1;
  const spanZ = maxZ - minZ + 1;
  const fill = cells.length / (spanX * spanZ);
  if (fill >= MIN_COMPONENT_FILL || (spanX <= 2 && spanZ <= 2)) {
    out.push(buildCellsDraft(cells));
    return;
  }
  const splitX = spanX >= spanZ;
  const mid = splitX ? (minX + maxX) >> 1 : (minZ + maxZ) >> 1;
  const lo: AreaCell[] = [];
  const hi: AreaCell[] = [];
  for (const c of cells) ((splitX ? c.cx : c.cz) <= mid ? lo : hi).push(c);
  if (!lo.length || !hi.length) {
    out.push(buildCellsDraft(cells));
    return;
  }
  splitSparseComponent(lo, minCells, out);
  splitSparseComponent(hi, minCells, out);
};

const cellNeighbors = (idx: number, cx: number, cz: number): readonly number[] => {
  const out: number[] = [];
  if (cx > 0) out.push(idx - 1);
  if (cx + 1 < SAMPLES_PER_AXIS) out.push(idx + 1);
  if (cz > 0) out.push(idx - SAMPLES_PER_AXIS);
  if (cz + 1 < SAMPLES_PER_AXIS) out.push(idx + SAMPLES_PER_AXIS);
  return out;
};

const extractComponents = (
  grid: readonly (AreaGroup | undefined)[],
  coords: readonly (AreaCell | undefined)[],
  target: AreaGroup,
  minCells: number,
): readonly BoundsDraft[] => {
  const seen = new Uint8Array(SAMPLES_PER_AXIS * SAMPLES_PER_AXIS);
  const boxes: BoundsDraft[] = [];
  for (let start = 0; start < grid.length; start += 1) {
    if (seen[start] || grid[start] !== target) continue;
    const queue = [start];
    seen[start] = 1;
    const comp: AreaCell[] = [];
    for (let head = 0; head < queue.length; head += 1) {
      const idx = queue[head]!;
      const cell = coords[idx]!;
      comp.push(cell);
      for (const n of cellNeighbors(idx, cell.cx, cell.cz)) {
        if (seen[n] || grid[n] !== target) continue;
        seen[n] = 1;
        queue.push(n);
      }
    }
    splitSparseComponent(comp, minCells, boxes);
  }
  return boxes;
};

const emitBiomeChunk = (
  hf: WorldHeightfield,
  cx: number,
  cz: number,
  xs: readonly (readonly [number, number])[],
  zs: readonly (readonly [number, number])[],
  rules: readonly ({ readonly dry: boolean; readonly group: AreaGroup } | undefined)[],
  presets: ResolvedWorldAmbient['presets'],
  out: WorldAmbientEmitter[],
): void => {
  const grid = new Array<AreaGroup | undefined>(SAMPLES_PER_AXIS * SAMPLES_PER_AXIS);
  const coords = new Array<AreaCell | undefined>(SAMPLES_PER_AXIS * SAMPLES_PER_AXIS);
  const groups = new Set<AreaGroup>();
  for (let iz = 0; iz < zs.length; iz += 1) {
    const [wz, gz] = zs[iz]!;
    const row = gz * hf.gridSize;
    for (let ix = 0; ix < xs.length; ix += 1) {
      const [wx, gx] = xs[ix]!;
      const idx = row + gx;
      const sample = rules[hf.biomes[idx]!];
      const h = hf.heights[idx]!;
      if (!sample) continue;
      const { surface } = presets[sample.group.rule.preset];
      if (!surface && h <= hf.seaLevel) continue;
      if (sample.dry && h <= hf.seaLevel + 1) continue;
      const slot = iz * SAMPLES_PER_AXIS + ix;
      grid[slot] = sample.group;
      coords[slot] = { cx: ix, cz: iz, wx, h, wz };
      groups.add(sample.group);
    }
  }
  for (const group of groups) {
    const { rule, seed } = group;
    const { surface, height: lift } = presets[rule.preset];
    const boxes = extractComponents(grid, coords, group, surface ? 4 : 6);
    boxes.forEach((b, i) => {
      out.push({
        preset: rule.preset,
        shape: surface ? 'surface' : 'box',
        min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
        max: [Math.round(b.maxX), Math.round(b.maxY + lift), Math.round(b.maxZ)],
        rateScale: 1,
        seed: boxes.length === 1 ? `area_${cx}_${cz}_${seed}` : `area_${cx}_${cz}_${seed}_${i}`,
        stageMask: rule.stageMask,
      });
    });
  }
};

const collectBiomeAreaEmitters = (
  hf: WorldHeightfield,
  ruleByKind: ReadonlyMap<AmbientAreaKind, AmbientAreaRule>,
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const groups = new Map<
    AmbientAreaRule['preset'],
    Map<number, { readonly rule: AmbientAreaRule; seed: string }>
  >();
  const rules = hf.biomeProfiles.map(({ id }) => {
    const kind = ambient.layout.terrain.find(([biome]) => biome === id)?.[1];
    const rule = kind && ruleByKind.get(kind);
    if (!rule) return undefined;
    let masks = groups.get(rule.preset);
    if (!masks) groups.set(rule.preset, (masks = new Map()));
    let group = masks.get(rule.stageMask);
    if (!group) masks.set(rule.stageMask, (group = { rule, seed: rule.preset }));
    return { dry: ambient.layout.dry.includes(rule.kind), group };
  });
  for (const [preset, masks] of groups) {
    if (masks.size === 1) continue;
    for (const [mask, group] of masks) group.seed = `${preset}_${mask}`;
  }
  const origin = worldChunkOrigin(hf, 0);
  const step = hf.chunkSize / SAMPLES_PER_AXIS;
  const samples = Array.from({ length: hf.chunksPerAxis }, (_, chunk) =>
    Array.from({ length: SAMPLES_PER_AXIS }, (_, i): readonly [number, number] => {
      const coord = worldChunkOrigin(hf, chunk) + (i + 0.5) * step;
      return [coord, worldGridIndex(hf, coord, origin)];
    }),
  );
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      emitBiomeChunk(hf, cx, cz, samples[cx]!, samples[cz]!, rules, ambient.presets, out);
    }
  }
};

const collectSunDustEmitters = (
  regions: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  sunlitRooms: readonly WorldLightEnclosure[],
  dustRule: AmbientAreaRule | undefined,
  out: WorldAmbientEmitter[],
): void => {
  if (!dustRule) return;
  const pushBox = (min: Vec3, max: Vec3, seed: string): void => {
    out.push({
      preset: dustRule.preset,
      shape: 'box',
      min: [Math.round(min[0]), Math.round(min[1]), Math.round(min[2])],
      max: [Math.round(max[0]), Math.round(max[1]), Math.round(max[2])],
      rateScale: 1,
      seed,
      stageMask: dustRule.stageMask,
    });
  };
  const roomIndexByChunk = new Map<string, number>();
  for (const room of sunlitRooms) {
    const key = chunkKey(
      regions,
      (room.min[0] + room.max[0]) * 0.5,
      (room.min[2] + room.max[2]) * 0.5,
    );
    const idx = roomIndexByChunk.get(key) ?? 0;
    roomIndexByChunk.set(key, idx + 1);
    pushBox(room.min, room.max, `dust_${key}_${idx}`);
  }
  for (const s of settlements) {
    const v = s.village;
    if (!v) continue;
    const [px, pz] = v.plazaCenter;
    const covered = sunlitRooms.some(
      (room) => px >= room.min[0] && px <= room.max[0] && pz >= room.min[2] && pz <= room.max[2],
    );
    if (covered) continue;
    const r = Math.max(4, Math.min(12, v.plazaRadius));
    pushBox(
      [px - r, v.plazaElevation, pz - r],
      [px + r, v.plazaElevation + 5, pz + r],
      `dust_plaza_${s.name}`,
    );
  }
};

const collectSettlementChimneys = (
  s: WorldCompiledSettlement,
  buildings: readonly LitBuilding[],
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const preset = ambient.structureChimneyPreset;
  const spec = ambient.presets[preset];
  for (const b of buildings) {
    const { alias, building } = b.placement;
    const rateScale = tagMatcher(ambient.layout.boosted)(building?.tags ?? [])
      ? ambient.layout.rate
      : 1;
    const fires = b.lights.filter((l) => l.kind === ambient.layout.light);
    const lightRef = fires[0] ? `${s.name}/${alias}/${fires[0].id}` : undefined;
    buildingVents(b, fires).forEach(({ at, radius }, i) => {
      const pt = {
        shape: 'point' as const,
        position: roundPoint(placementWorldPoint(b.placement, at)),
        rateScale,
        seed: `smoke_${s.name}_${alias}_${i + 1}`,
        stageMask: spec.stageMask,
        ...(lightRef ? { lightRef } : {}),
        preset,
      };
      out.push(spec.requiresRadius ? { ...pt, radius: round2(radius) } : pt);
    });
  }
};

/** Collects deterministic, chunk-capped visual ambient VFX emitters from resolved rules. */
export const collectVisualAmbientEmitters = (
  ctx: AmbientCollectContext,
): readonly WorldAmbientEmitter[] => {
  const { ambient, heightfield, settlements, sunlitRooms } = ctx;
  const out: WorldAmbientEmitter[] = [];
  const ruleByKind = new Map<AmbientAreaKind, AmbientAreaRule>(
    ambient.areaRules.map((r) => [r.kind, r]),
  );
  const chunksPerAxis = Math.max(
    1,
    Math.min(heightfield.chunksPerAxis, Math.floor(heightfield.size / MIN_AREA_SIZE_M)),
  );
  const regions = { ...heightfield, chunksPerAxis, chunkSize: heightfield.size / chunksPerAxis };
  collectBiomeAreaEmitters(regions, ruleByKind, ambient, out);
  collectSunDustEmitters(regions, settlements, sunlitRooms, ruleByKind.get('sunlit_shaft'), out);

  const flowers = new Map<string, BoundsDraft>();
  const recordFlower = (prop: Pick<PropPose, 'asset' | 'position'>) => {
    const asset = prop.asset.includes('/')
      ? (resolveTreeAsset(ambient.growth, prop.asset) ?? prop.asset)
      : prop.asset;
    if (ambient.layout.flowers.includes(asset)) {
      addBoundsPoint(
        flowers,
        chunkKey(regions, prop.position[0], prop.position[2]),
        ...prop.position,
      );
    }
  };
  for (const s of settlements) {
    collectSettlementChimneys(s, ctx.buildingsBySettlement.get(s.name) ?? [], ambient, out);
    for (const prop of s.village?.props ?? []) {
      collectPropEmitters(
        prop,
        `${s.name}_${prop.id}`,
        prop.emitsLight ? `light_${s.name}_${prop.id}` : undefined,
        ambient,
        out,
        true,
      );
      recordFlower(prop);
    }
  }
  for (const poi of ctx.pois) {
    collectPropEmitters(
      poi,
      `poi_${poi.name}`,
      ambient.fixtures[poi.asset]?.emitsLight ? `light_poi_${poi.name}` : undefined,
      ambient,
      out,
    );
    recordFlower(poi);
  }
  forEachScatterPose(ctx.scatters, (prop, key) => {
    recordFlower(prop);
    if (ambient.propRules[prop.asset]) collectPropEmitters(prop, key, undefined, ambient, out);
  });
  const flowerRule = ruleByKind.get('orchard_flower');
  if (flowerRule) {
    for (const [key, b] of flowers) {
      const x0 = worldChunkOrigin(regions, worldChunkIndex(regions, b.minX));
      const z0 = worldChunkOrigin(regions, worldChunkIndex(regions, b.minZ));
      out.push({
        preset: flowerRule.preset,
        shape: 'box',
        min: [
          Math.max(x0, Math.floor(b.minX - 2)),
          Math.floor(b.minY),
          Math.max(z0, Math.floor(b.minZ - 2)),
        ],
        max: [
          Math.min(x0 + regions.chunkSize, Math.ceil(b.maxX + 2)),
          Math.ceil(b.maxY + 6),
          Math.min(z0 + regions.chunkSize, Math.ceil(b.maxZ + 2)),
        ],
        rateScale: 1,
        seed: `petal_${key}`,
        stageMask: flowerRule.stageMask,
      });
    }
  }

  out.sort((a, b) => {
    const pa = a.radius !== undefined ? 0 : a.shape === 'point' ? 1 : 2;
    const pb = b.radius !== undefined ? 0 : b.shape === 'point' ? 1 : 2;
    return pa !== pb || pa === 0 ? pa - pb : compareByPresetAnchor(a, b);
  });
  return capEmittersPerChunk(heightfield, out, WORLD_AMBIENT_TUNING.maxEmittersPerChunk);
};
