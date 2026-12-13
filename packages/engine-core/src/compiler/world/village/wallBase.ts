import { hash2d, type Xz } from './contract';
import { propSpecOf, type WorldPropAsset } from './propCatalog';
import { placeProp, type DressingCtx, type PropPose } from './propSite';
import { buildingRoleProfile, type YardKit } from './roles';
import { wallOutward, wallRuns, type WallRun, type WallSide } from './shell';
import { yardPoint, type BuildingYard } from './yardAnchors';

type WallFace = 'street' | 'side' | 'back';

const FACE: Readonly<Record<WallSide, WallFace>> = {
  front: 'street',
  right: 'side',
  left: 'side',
  back: 'back',
};
const TURN: Readonly<Record<WallSide, number>> = {
  front: 0,
  right: 90,
  back: 180,
  left: 270,
};

/** Pieces that reach above a window sill, so they only stand against blind wall. */
const TALL: ReadonlySet<WorldPropAsset> = new Set(['barrel_stack', 'wall_ivy', 'split_firewood']);

const TRADE: Readonly<Record<WallFace, readonly WorldPropAsset[]>> = {
  street: ['village_bench', 'stone_planter', 'barrel_stack', 'flower_trough', 'grain_sacks'],
  side: ['barrel_stack', 'village_crates', 'grain_sacks', 'wall_ivy', 'village_barrels'],
  back: ['village_crates', 'split_firewood', 'barrel_stack', 'grain_sacks'],
};
const HOME: Readonly<Record<WallFace, readonly WorldPropAsset[]>> = {
  street: ['flower_trough', 'herb_pots', 'stone_planter', 'village_bench', 'flower_trough'],
  side: ['split_firewood', 'wall_ivy', 'village_barrels', 'grain_sacks', 'village_crates'],
  back: ['split_firewood', 'wall_ivy', 'village_crates', 'village_barrels'],
};
const CIVIC: Readonly<Record<WallFace, readonly WorldPropAsset[]>> = {
  street: ['stone_planter', 'village_bench'],
  side: ['wall_ivy', 'stone_planter', 'village_bench'],
  back: ['wall_ivy', 'split_firewood'],
};

const CLUTTER: Readonly<Record<YardKit, typeof HOME | null>> = {
  cottage: HOME,
  farm: HOME,
  shopfront: TRADE,
  forge: TRADE,
  inn: TRADE,
  civic: CIVIC,
  none: null,
};

/** Bare wall left between two pieces, shortest to longest. */
const GAPS: Readonly<Record<WallFace, Xz>> = {
  street: [0.3, 1.5],
  side: [0.3, 1.9],
  back: [1.2, 4],
};
const NUDGE_M = 0.5;
const TOUCH_M = 0.05;

const posesAt = (yard: BuildingYard, run: WallRun, along: number, halfDepth: number): PropPose => {
  const [nx, nz] = wallOutward(run.side);
  const out = run.faceM + halfDepth + TOUCH_M;
  return {
    at: yardPoint(yard, nx * out + Math.abs(nz) * along, nz * out + Math.abs(nx) * along),
    facingDeg: yard.entry.placement.facingDeg + TURN[run.side],
  };
};

/** Stands one piece against the wall at `along` if it fits the run, and returns its width. */
const standPiece = (
  ctx: DressingCtx,
  yard: BuildingYard,
  run: WallRun,
  along: number,
  asset: WorldPropAsset,
): number => {
  const { half, kind } = propSpecOf(asset);
  if (along + half[0] * 2 > run.to || (TALL.has(asset) && !run.blind)) return 0;
  const { alias, padElevation } = yard.entry.placement;
  const placed = placeProp(
    ctx,
    {
      id: `wall_${kind}_${alias}_${ctx.props.length}`,
      asset,
      zone: 'paved',
      levelY: padElevation,
      optional: true,
      flush: true,
    },
    [posesAt(yard, run, along + half[0], half[1])],
  );
  return placed ? half[0] * 2 : 0;
};

export const firstWallWidth = (
  choices: readonly WorldPropAsset[],
  turn: number,
  attempt: (asset: WorldPropAsset) => number,
): number => {
  for (let i = 0; i < choices.length; i += 1) {
    const width = attempt(choices[(turn + i) % choices.length]!);
    if (width) return width;
  }
  return 0;
};

/** Walks along a wall, setting pieces down with uneven gaps between them. */
const clutterRun = (
  ctx: DressingCtx,
  yard: BuildingYard,
  run: WallRun,
  choices: readonly WorldPropAsset[],
): void => {
  const [least, most] = GAPS[FACE[run.side]];
  const [x, z] = yardPoint(yard, run.faceM, run.from);
  let turn = Math.floor(hash2d(x, z, 701) * choices.length);
  let along = run.from + hash2d(x, z, 709) * 0.8;
  const attempt = (asset: WorldPropAsset) => standPiece(ctx, yard, run, along, asset);
  while (along < run.to) {
    const wide = firstWallWidth(choices, turn, attempt);
    turn += 1;
    along += wide ? wide + least + hash2d(x + along, z, 719) * (most - least) : NUDGE_M;
  }
};

const SEAM_PITCH_M = 0.95;
const SEAM_SHARE = 0.62;

/** Moss and weeds along the seam where a wall meets the paving, wherever nothing else stands. */
const growSeam = (ctx: DressingCtx, yard: BuildingYard, run: WallRun): void => {
  for (let along = run.from; along < run.to; along += SEAM_PITCH_M) {
    const [x, z] = yardPoint(yard, along, run.faceM + TURN[run.side]);
    if (hash2d(x, z, 727) > SEAM_SHARE) continue;
    standPiece(ctx, yard, run, along, hash2d(x, z, 733) < 0.6 ? 'wall_moss' : 'wall_weeds');
  }
};

/** Grounds every building: goods, seats and planters against its walls, then moss in the seams. */
export const groundWalls = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  if (ctx.village.dressing !== 'high') return;
  const sites = yards.flatMap((yard) => {
    const { placement, structureRef } = yard.entry;
    const kit = CLUTTER[buildingRoleProfile(placement.role).yard];
    return wallRuns(structureRef, placement.footprint).map((run) => ({
      yard,
      run,
      kit,
    }));
  });
  for (const { yard, run, kit } of sites) {
    if (kit) clutterRun(ctx, yard, run, kit[FACE[run.side]]);
  }
  for (const { yard, run } of sites) growSeam(ctx, yard, run);
};
