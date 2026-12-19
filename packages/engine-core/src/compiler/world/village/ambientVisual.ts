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

const emitBiomeChunk = (
  hf: WorldHeightfield,
  cx: number,
  cz: number,
  xs: readonly (readonly [number, number])[],
  zs: readonly (readonly [number, number])[],
  rules: readonly (
    | { readonly dry: boolean; readonly group: { readonly rule: AmbientAreaRule; seed: string } }
    | undefined
  )[],
  presets: ResolvedWorldAmbient['presets'],
  out: WorldAmbientEmitter[],
): void => {
  const drafts = new Map<{ readonly rule: AmbientAreaRule; seed: string }, BoundsDraft>();
  for (const [wz, gz] of zs) {
    const row = gz * hf.gridSize;
    for (const [wx, gx] of xs) {
      const idx = row + gx;
      const sample = rules[hf.biomes[idx]!];
      const h = hf.heights[idx]!;
      if (!sample || (sample.dry && h <= hf.seaLevel + 1)) continue;
      addBoundsPoint(drafts, sample.group, wx, h, wz);
    }
  }
  for (const [{ rule, seed }, b] of drafts) {
    const { surface, height: lift } = presets[rule.preset];
    if (b.count < (surface ? 4 : 6)) continue;
    out.push({
      preset: rule.preset,
      shape: surface ? 'surface' : 'box',
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY + lift), Math.round(b.maxZ)],
      rateScale: 1,
      seed: `area_${cx}_${cz}_${seed}`,
      stageMask: rule.stageMask,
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
  const byChunk = new Map<string, BoundsDraft>();
  const addBox = (min: Vec3, max: Vec3) => {
    const key = chunkKey(regions, (min[0] + max[0]) * 0.5, (min[2] + max[2]) * 0.5);
    addBoundsPoint(byChunk, key, ...min);
    addBoundsPoint(byChunk, key, ...max);
  };
  for (const room of sunlitRooms) addBox(room.min, room.max);
  for (const s of settlements) {
    const v = s.village;
    if (!v) continue;
    const [px, pz] = v.plazaCenter;
    if (byChunk.has(chunkKey(regions, px, pz))) continue;
    const r = Math.max(4, Math.min(12, v.plazaRadius));
    addBox([px - r, v.plazaElevation, pz - r], [px + r, v.plazaElevation + 5, pz + r]);
  }
  for (const [key, b] of byChunk) {
    out.push({
      preset: dustRule.preset,
      shape: 'box',
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY), Math.round(b.maxZ)],
      rateScale: 1,
      seed: `dust_${key}`,
      stageMask: dustRule.stageMask,
    });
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
