import { worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import { round2 } from '@ashfox/internal-contracts';
import type { WorldCaveLighting } from '../../project/world/contract';
import type {
  WorldCaveChamber,
  WorldCaveOpening,
  WorldCompiledCave,
  WorldCaveSegment,
  WorldCompiledRoad,
  WorldRiver,
  WorldWaterfall,
} from './contract';
import type { WorldNightLight } from './emission';
import type { WorldLightEnclosure } from './contractWorldEnv';
import { WorldReachTieredBins, WorldSpatialBins } from './spatialBins';
import { conservativeAround } from './subCoverage';
import { type HeightGrid, sampleGridBilinear } from './noise';

const LIGHT_COLOR: Readonly<Record<WorldCaveLighting, string>> = {
  torch: '#ff9d47',
  lantern: '#ffd28a',
  crystal: '#62e0ff',
  strip: '#e6f2ff',
  none: '#000000',
};

const LIGHT_SPEC: Readonly<Record<WorldCaveLighting, readonly [number, number]>> = {
  torch: [12, 1.4],
  lantern: [13, 1.3],
  crystal: [11, 1.15],
  strip: [14, 1.5],
  none: [0, 0],
};

export const indexCaveOpenings = (openings: readonly WorldCaveOpening[]) => {
  const bins = new WorldReachTieredBins<{ x: number; z: number; reach: number }>(8);
  // At identical centres the largest disc contains every smaller opening.
  const centers = new Map<number, Map<number, number>>();
  for (const opening of openings) {
    const [x, , z] = opening.position;
    const reach =
      opening.kind === 'skylight' ? opening.radius + 1 : Math.max(5.5, opening.radius * 1.85);
    let row = centers.get(z);
    if (!row) {
      row = new Map();
      centers.set(z, row);
    }
    row.set(x, Math.max(row.get(x) ?? 0, reach));
  }
  for (const [z, row] of centers) {
    for (const [x, reach] of row) bins.add(x, z, reach, { x, z, reach });
  }
  return (wx: number, wz: number) =>
    bins.someNear(
      wx,
      wz,
      0,
      ({ x, z, reach }) =>
        Math.abs(wx - x) <= reach &&
        Math.abs(wz - z) <= reach &&
        Math.hypot(wx - x, wz - z) <= reach,
    );
};

/** Enforces minimum rock overburden `ceilingY <= surfaceBedY - 3.0m` outside portals/skylights. */
export const clampOverburdenAndWater = (
  floorY: number,
  ceilingY: number,
  wx: number,
  wz: number,
  heights: HeightGrid,
  gridSize: number,
  size: number,
  nearOpening: ReturnType<typeof indexCaveOpenings>,
): readonly [number, number] => {
  if (nearOpening(wx, wz)) return [floorY, ceilingY];
  const bedY = sampleGridBilinear(heights, gridSize, size, wx, wz);
  const maxCeil = bedY - 3.0;
  const clampedCeil = Math.min(ceilingY, maxCeil);
  const span = Math.max(2.6, Math.min(4.0, ceilingY - floorY));
  const clampedFloor = Math.min(floorY, clampedCeil - span);
  return [clampedFloor, clampedCeil];
};

export const resolveCaveWater = (requested: number | undefined, ceiling: number) =>
  requested === undefined ? {} : { waterLevel: Math.min(requested, ceiling - 1.5) };

/** Re-enforces minimum 3.0m overburden against finalized/quantized terrain column heights. */
export const enforceCaveOverburden = (
  caves: readonly WorldCompiledCave[],
  heights: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldCompiledCave[] => {
  if (caves.length === 0) return caves;
  return caves.map((c) => {
    const nearOpening = indexCaveOpenings(c.openings);
    return {
      ...c,
      segments: c.segments.map((sg) => {
        const [fl, cl] = clampOverburdenAndWater(
          sg.floorY,
          sg.ceilingY,
          sg.center[0],
          sg.center[2],
          heights,
          gridSize,
          size,
          nearOpening,
        );
        if (fl === sg.floorY && cl === sg.ceilingY) return sg;
        return {
          ...sg,
          center: [sg.center[0], fl, sg.center[2]],
          floorY: fl,
          ceilingY: cl,
          height: cl - fl,
          ...resolveCaveWater(sg.waterLevel, cl),
        };
      }),
    };
  });
};

type NetworkPoint<T> = { readonly owner: T; readonly point: readonly [number, number, number] };
const indexNetwork = <T extends WorldCompiledRoad | WorldRiver>(network: readonly T[]) => {
  const bins = new WorldSpatialBins<NetworkPoint<T>>(8);
  for (const owner of network)
    for (const point of owner.points) bins.addPoint(point[0], point[2], { owner, point });
  return bins;
};

export const attachRoadSurfacesToCaves = (
  caves: readonly WorldCompiledCave[],
  roads: readonly WorldCompiledRoad[],
): readonly WorldCompiledCave[] => {
  if (caves.length === 0 || roads.length === 0 || !caves.some((c) => c.connectRoads)) return caves;
  const bins = indexNetwork(roads);
  return caves.map((c) => {
    if (!c.connectRoads) return c;
    const [x, , z] = c.entrance;
    const reach = c.radius + 4;
    const hitRoad = bins.findFirst(
      conservativeAround(x, z, reach),
      ({ point }) => Math.hypot(point[0] - x, point[2] - z) <= reach,
    )?.owner;
    if (!hitRoad) return c;
    return {
      ...c,
      portals: c.portals.map((p) => ({ ...p, roadSurface: hitRoad.surface })),
      segments: c.segments.map((s) => (s.branchId ? s : { ...s, roadSurface: hitRoad.surface })),
    };
  });
};

const findChamberRimStream = (
  ch: WorldCaveChamber,
  poolY: number,
  streams: WorldSpatialBins<NetworkPoint<WorldRiver>>,
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
): {
  readonly pt: readonly [number, number, number];
  readonly riverId: string;
  readonly width: number;
} | null => {
  let bestPt: readonly [number, number, number] | null = null;
  let bestDist = Infinity;
  let riverId = 'cenote';
  let width = 2.0;
  const reach = ch.skylight + 3.5;
  const bounds = conservativeAround(ch.center[0], ch.center[2], reach);
  for (const { owner: r, point: p } of streams.query(bounds)) {
    const d = Math.hypot(p[0] - ch.center[0], p[2] - ch.center[2]);
    if (d >= ch.skylight * 0.7 && d <= reach && p[1] - poolY >= 3.0 && d < bestDist) {
      bestDist = d;
      bestPt = p;
      riverId = r.id;
      width = Math.min(4.0, Math.max(1.4, r.width));
    }
  }
  if (!bestPt) {
    const wl = sampleGridBilinear(
      waterLevel,
      gridSize,
      size,
      ch.center[0] + ch.skylight + 0.8,
      ch.center[2],
    );
    if (!Number.isNaN(wl) && wl - poolY >= 3.0) {
      bestPt = [ch.center[0] + ch.skylight + 0.5, wl, ch.center[2]];
    }
  }
  return bestPt ? { pt: bestPt, riverId, width } : null;
};

/** Emits coupled cenote waterfalls when a surface river intersects a chamber `skylight` rim. */
export const detectCenoteWaterfalls = (
  caves: readonly WorldCompiledCave[],
  rivers: readonly WorldRiver[],
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldWaterfall[] => {
  const out: WorldWaterfall[] = [];
  let streams: WorldSpatialBins<NetworkPoint<WorldRiver>> | undefined;
  for (const cave of caves) {
    for (const ch of cave.chambers) {
      if (ch.skylight <= 0) continue;
      const poolY = ch.waterLevel ?? ch.center[1];
      streams ??= indexNetwork(rivers);
      const hit = findChamberRimStream(ch, poolY, streams, waterLevel, gridSize, size);
      if (!hit) continue;
      const dx = ch.center[0] - hit.pt[0];
      const dz = ch.center[2] - hit.pt[2];
      const len = Math.hypot(dx, dz) || 1;
      const dir: readonly [number, number] = [dx / len, dz / len];
      const rimX = ch.center[0] - dir[0] * Math.max(0.5, ch.skylight - 0.6);
      const rimZ = ch.center[2] - dir[1] * Math.max(0.5, ch.skylight - 0.6);
      out.push({
        id: `cenote_${cave.name}_${ch.id}_fall`,
        riverId: hit.riverId,
        top: [round2(rimX), round2(hit.pt[1]), round2(rimZ)],
        bottom: [round2(rimX + dir[0] * 1.4), round2(poolY), round2(rimZ + dir[1] * 1.4)],
        width: hit.width,
        drop: round2(hit.pt[1] - poolY),
        direction: dir,
        subterranean: true,
      });
    }
  }
  return out;
};

/** The box around a run of tunnel segments: their rings from floor to ceiling. */
const segmentEnclosure = (segments: readonly WorldCaveSegment[]): WorldLightEnclosure => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const { center, radius, floorY, ceilingY } of segments) {
    min[0] = Math.min(min[0]!, center[0] - radius);
    min[1] = Math.min(min[1]!, floorY);
    min[2] = Math.min(min[2]!, center[2] - radius);
    max[0] = Math.max(max[0]!, center[0] + radius);
    max[1] = Math.max(max[1]!, ceilingY);
    max[2] = Math.max(max[2]!, center[2] + radius);
  }
  return {
    min: [round2(min[0]!), round2(min[1]!), round2(min[2]!)],
    max: [round2(max[0]!), round2(max[1]!), round2(max[2]!)],
  };
};

const chamberEnclosure = ({ center: [x, y, z], rx, rz, height }: WorldCaveChamber) => ({
  min: [round2(x - rx), round2(y), round2(z - rz)] as const,
  max: [round2(x + rx), round2(y + height), round2(z + rz)] as const,
});

function* tunnelLights(segments: readonly WorldCaveSegment[], step: number) {
  const half = Math.ceil(step / 2);
  let start = 0;
  while (start < segments.length) {
    let end = start + 1;
    while (end < segments.length && !segments[end]!.breakBefore) end++;
    const first = Math.min(start + 2, end - 1);
    for (let i = first; i < end; i += step) {
      const from = i === first ? start : i - half;
      const to = i + step >= end ? end : i + half + 1;
      yield { i, enclosure: segmentEnclosure(segments.slice(from, to)) };
    }
    start = end;
  }
}

/**
 * Emits always-active 24/7 subterranean light descriptors from cave lighting profiles. Each
 * tunnel light encloses the run of segments around it, the first and last reaching the tunnel
 * ends, and each chamber light its chamber, so the runtime knows when the viewer is in the cave.
 */
export const collectCaveSubterraneanLights = (
  caves: readonly WorldCompiledCave[],
): readonly WorldNightLight[] => {
  const lights: WorldNightLight[] = [];
  for (const c of caves) {
    if (c.lighting === 'none') continue;
    const color = LIGHT_COLOR[c.lighting];
    const [radius, intensity] = LIGHT_SPEC[c.lighting];
    const step = c.lighting === 'strip' ? 8 : 10;
    for (const { i, enclosure } of tunnelLights(c.segments, step)) {
      const sg = c.segments[i]!;
      lights.push({
        id: `sublight_${c.name}_${i}`,
        sourceKind: 'cave',
        fixture: worldLightFixtures.require('cave').id,
        position: [
          round2(sg.center[0]),
          round2(Math.min(sg.ceilingY - 0.5, sg.floorY + 2.6)),
          round2(sg.center[2]),
        ],
        color,
        radius,
        intensity,
        enclosure,
      });
    }
    for (const ch of c.chambers) {
      lights.push({
        id: `sublight_${c.name}_ch_${ch.id}`,
        sourceKind: 'cave',
        fixture: worldLightFixtures.require('cave').id,
        position: [
          round2(ch.center[0]),
          round2(ch.center[1] + Math.min(3.5, ch.height - 0.6)),
          round2(ch.center[2]),
        ],
        color,
        radius: radius + 4,
        intensity: intensity * 1.15,
        enclosure: chamberEnclosure(ch),
      });
    }
  }
  return lights;
};
