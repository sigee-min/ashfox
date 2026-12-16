import type { Request } from './kits';
import { hash2d } from '../../../math/noise';
import { firstWallWidth, type DressingCtx } from '../village/propSite';
import { ground, zoneItems, yardTags } from './selection';
import { wallOutward, wallRuns, type WallRun } from '../village/shell';
import { yardPoint, type BuildingYard } from '../village/yardAnchors';

type Piece = Request & { solve: ReturnType<typeof ground> };
const TURN = { front: 0, right: 90, back: 180, left: 270 };
const GAPS = { front: [0.3, 1.5], side: [0.3, 1.9], back: [1.2, 4] } as const;
const face = ({ side }: WallRun) => (side === 'right' || side === 'left' ? 'side' : side);
type Site = { ctx: DressingCtx; yard: BuildingYard; run: WallRun; kit: Piece[] };
const stand = ({ ctx, yard, run }: Site, start: number, { asset, blind, solve }: Piece) => {
  const {
    half: [width, depth],
    kind,
  } = ctx.clearance.fixtures[asset]!;
  if (start + 2 * width > run.to || (blind && !run.blind)) return 0;
  const [x, z] = wallOutward(run.side),
    out = run.faceM + depth + 0.05,
    along = start + width;
  const at = yardPoint(yard, x * out + Math.abs(z) * along, z * out + Math.abs(x) * along);
  const { alias, facingDeg } = yard.entry.placement;
  const id = `wall_${kind}_${alias}_${ctx.props.length}`;
  return solve(id, [{ at, facingDeg: facingDeg + TURN[run.side] }]) ? 2 * width : 0;
};
const clutter = (site: Site) => {
  const { yard, run, kit } = site;
  const items = kit.filter((i) => i.at === face(run));
  if (!items.length) return;
  const [least, most] = GAPS[face(run)];
  const [x, z] = yardPoint(yard, run.faceM, run.from);
  let turn = Math.floor(hash2d(Math.round(x * 10), Math.round(z * 10), 701) * items.length);
  let along = run.from + hash2d(Math.round(x * 10), Math.round(z * 10), 709) * 0.8;
  while (along < run.to) {
    const wide = firstWallWidth(items, turn++, (item) => stand(site, along, item));
    along += wide
      ? wide +
        least +
        hash2d(Math.round((x + along) * 10), Math.round(z * 10), 719) * (most - least)
      : 0.5;
  }
};
const seam = (site: Site) => {
  const { yard, run, kit } = site;
  const items = kit.filter((i) => i.at === 'seam');
  if (!items.length) return;
  for (let along = run.from; along < run.to; along += 0.95) {
    const [x, z] = yardPoint(yard, along, run.faceM + TURN[run.side]);
    if (hash2d(Math.round(x * 10), Math.round(z * 10), 727) > 0.62) continue;
    const roll = hash2d(Math.round(x * 10), Math.round(z * 10), 733);
    stand(site, along, items.find((i) => roll < (i.chance ?? 1)) ?? items[0]!);
  }
};
/** Grounds every building: goods, seats and planters against its walls, then moss in the seams. */
export const groundWalls = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  if (ctx.village.dressing !== 'high') return;
  const sites = yards.flatMap((yard) => {
    const { placement, structureRef } = yard.entry;
    const options = {
      zone: 'paved',
      optional: true,
      flush: true,
      levelY: placement.padElevation,
    } as const;
    const items = zoneItems(ctx, 'wall_base', yardTags(placement), yardPoint(yard, 0, 0));
    const kit = items.map((i) => ({ ...i, solve: ground(ctx, i, options) }));
    return wallRuns(structureRef, placement.footprint).map((run) => ({ yard, run, ctx, kit }));
  });
  sites.forEach(clutter);
  sites.forEach(seam);
};
