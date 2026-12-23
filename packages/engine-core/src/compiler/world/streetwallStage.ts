import { placementCenter } from './placement';
import type {
  WorldBoulevardSpec,
  WorldStreetwallSpec,
} from '../../project/world/boulevard/contract';
import type { WorldTowerStackSpec } from '../../project/world/contract';
import { failWorldLayout } from '../../project/world/parseSpec';
import { failWorldImport } from '../../project/world/failure';
import type {
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldStructureCatalog,
  WorldStructureRef,
} from './contract';
import { placementBounds } from './footprint';
import type { BoulevardLayout } from './village/boulevard/contract';
import { sampleBoulevardGradeY } from './village/boulevard/frame';
import { doorThresholdOf, type VillageTerrainEnv } from './village/contract';
import { planStreetwall, type StreetwallLot, type StreetwallModules } from './village/streetwall';
import { assertTowerHeight, resolveTowerStack } from './village/towerStack';

const AXIS_EPS = 1e-9;

const moduleRef = (
  name: string,
  structures: WorldStructureCatalog,
  spec: WorldStreetwallSpec,
  file: string,
): WorldStructureRef =>
  structures.get(name) ??
  failWorldImport(file, spec.span, 'resolved streetwall module import', name, [
    ...structures.keys(),
  ]);

const resolveModules = (
  spec: WorldStreetwallSpec,
  structures: WorldStructureCatalog,
  file: string,
): StreetwallModules => {
  const podiums = spec.podiums.map((n) => moduleRef(n, structures, spec, file));
  const shaft = moduleRef(spec.variants[0]!, structures, spec, file);
  const podiumWidths = podiums.map((p) => p.size[0]);
  if (new Set(podiumWidths).size !== podiumWidths.length || podiums.length > 2) {
    failWorldLayout(
      file,
      spec.span,
      'one or two streetwall podiums of distinct width',
      `${podiumWidths}`,
    );
  }
  return { podiumWidths, shaftWidth: shaft.size[0], depth: podiums[0]!.size[2] };
};

const assertAxisAligned = (section: BoulevardLayout, spec: WorldStreetwallSpec, file: string) => {
  const [ax, az] = section.axis;
  if (Math.abs(Math.abs(ax) - 1) < AXIS_EPS || Math.abs(Math.abs(az) - 1) < AXIS_EPS) return;
  failWorldLayout(
    file,
    spec.span,
    'axis-aligned boulevard for a streetwall',
    `axis (${ax}, ${az})`,
  );
};

/** Seats the lot pad: terrain under the podium footprint is set to its base elevation. */
const sealLotPad = (env: VillageTerrainEnv, placement: WorldCompiledPlacement): void => {
  const b = placementBounds(placement);
  const half = env.size * 0.5;
  const maxC = env.gridSize - 1;
  const cell = (w: number) => Math.max(0, Math.min(maxC, Math.round((w + half) / env.cellSize)));
  for (let gz = cell(b.minZ); gz <= cell(b.maxZ); gz += 1) {
    for (let gx = cell(b.minX); gx <= cell(b.maxX); gx += 1) {
      env.heights[gz * env.gridSize + gx] = placement.position[1];
      env.lockedPads[gz * env.gridSize + gx] = 1;
    }
  }
};

const placeLot = (
  ctx: {
    env: VillageTerrainEnv;
    section: BoulevardLayout;
    spec: WorldStreetwallSpec;
    settlement: string;
    file: string;
  },
  lot: StreetwallLot,
  structures: WorldStructureCatalog,
): WorldCompiledPlacement => {
  const { section, spec, file } = ctx;
  const podium = moduleRef(spec.podiums[lot.podium]!, structures, spec, file);
  const tower: WorldTowerStackSpec = {
    shaft: spec.variants[lot.variant]!,
    floors: lot.floors,
    crown: spec.crown,
    anchor: lot.anchor,
    span: spec.span,
  };
  const stack = resolveTowerStack(tower, podium, structures, file);
  const mid = (lot.station[0] + lot.station[1]) / 2;
  const curb = section.sidewalks[lot.side === 'left' ? 0 : 1].curbHeightM;
  const y = Math.round(sampleBoulevardGradeY(section.gradeProfile, mid) + curb);
  const [x, z] = placementCenter(
    ctx.env,
    lot.center,
    [podium.size[0], podium.size[2]],
    lot.facingDeg,
  );
  assertTowerHeight(y, stack.totalHeight, spec.span, file);
  return {
    settlement: ctx.settlement,
    structure: podium.id,
    alias: `${ctx.settlement}/${lot.side}_${lot.index + 1}`,
    position: [x, y, z],
    facingDeg: lot.facingDeg,
    footprint: [podium.size[0], podium.size[2]],
    doorThreshold: doorThresholdOf(
      [x, z],
      lot.facingDeg,
      [podium.size[0], podium.size[2]],
      1.5,
      podium,
    ),
    padElevation: y,
    maxClearanceDelta: 0,
    stack: { levels: stack.levels, frame: stack.frame },
  };
};

export const streetwallSettlementName = (name: string): string => `${name}_streetwall`;

const compileStreetwall = (
  spec: WorldBoulevardSpec & { readonly streetwall: WorldStreetwallSpec },
  section: BoulevardLayout,
  ctx: {
    theme: import('./contract').SettlementTheme;
    env: VillageTerrainEnv;
    structures: WorldStructureCatalog;
    seed: number;
    file: string;
  },
): WorldCompiledSettlement => {
  const wall = spec.streetwall;
  assertAxisAligned(section, wall, ctx.file);
  const modules = resolveModules(wall, ctx.structures, ctx.file);
  const plan = planStreetwall(section, wall, modules, ctx.seed);
  const settlement = streetwallSettlementName(spec.name);
  const lotCtx = { env: ctx.env, section, spec: wall, settlement, file: ctx.file };
  const placements = plan.lots.map((lot) => placeLot(lotCtx, lot, ctx.structures));
  for (const p of placements) sealLotPad(ctx.env, p);
  const at: readonly [number, number] = [
    (section.from[0] + section.to[0]) / 2,
    (section.from[1] + section.to[1]) / 2,
  ];
  return {
    name: settlement,
    at,
    radius: section.length / 2 + section.totalWidth,
    safeZone: 0,
    theme: ctx.theme,
    padElevation: placements[0]?.padElevation ?? sampleBoulevardGradeY(section.gradeProfile, 0),
    placements,
  };
};

/** World hook: one tower-only settlement per boulevard that declares a `streetwall`. */
export const compileStreetwalls = (
  boulevards: readonly WorldBoulevardSpec[],
  sections: readonly BoulevardLayout[],
  ctx: {
    theme: import('./contract').SettlementTheme;
    env: VillageTerrainEnv;
    structures: WorldStructureCatalog;
    seed: number;
    file: string;
  },
): readonly WorldCompiledSettlement[] =>
  boulevards.flatMap((spec, idx) =>
    spec.streetwall
      ? [
          {
            boulevardIndex: idx,
            ...compileStreetwall({ ...spec, streetwall: spec.streetwall }, sections[idx]!, {
              ...ctx,
              seed: ctx.seed + idx,
            }),
          },
        ]
      : [],
  );
