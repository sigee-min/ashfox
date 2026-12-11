import type { WorldCompiledFarmPlot } from '../contractCivil';
import { hash2d, type Xz } from './contract';
import { placePlant, type DressingCtx } from './propSite';
import { yardPoint, type BuildingYard } from './yardAnchors';

const CORNER_BUSHES = ['berry_bush', 'boxwood_bush', 'lilac_bush'] as const;
/** Corners left bare, so gardens do not repeat each other. */
const BARE_SHARE = 0.4;
/** A bush reaches one block around its stem, so it stands this far in or out of the corner. */
const CORNER_OFFSETS: readonly Xz[] = [
  [1.7, 1.7],
  [3, 1.7],
  [1.7, 3],
  [1.7, -1.6],
  [-1.6, 1.7],
  [-1.2, -1.2],
];

const bushAt = ([x, z]: Xz): (typeof CORNER_BUSHES)[number] =>
  CORNER_BUSHES[Math.floor(hash2d(x, z, 601) * CORNER_BUSHES.length)]!;

/**
 * Softens each back corner of a fenced garden with a bush, inside the fence or just beyond it;
 * plants nothing unless the world imports the `shrub_hedge` natural family.
 */
export const plantYardCorners = (ctx: DressingCtx, yard: BuildingYard): void => {
  if (!ctx.trees.shrubs) return;
  const { lot, entry } = yard;
  [lot.minX, lot.maxX].forEach((edge, i) => {
    const inward = i === 0 ? 1 : -1;
    const at = yardPoint(yard, edge, lot.backZ);
    if (hash2d(at[0], at[1], 593) < BARE_SHARE) return;
    const spots = CORNER_OFFSETS.map(([x, z]) => yardPoint(yard, edge + x * inward, lot.backZ + z));
    const id = `bush_${entry.placement.alias}_${i + 1}`;
    placePlant(ctx, { id, kind: 'bush', asset: bushAt(at) }, spots);
  });
};

/** Hedgerow metres set outside a field's own fence. */
const HEDGE_OUT_M = 2;
const HEDGE_PITCH_M = 3;

/** Grows a hedgerow along the outer side of a field, away from the village, and turns its corners. */
export const plantHedgerow = (ctx: DressingCtx, plot: WorldCompiledFarmPlot): void => {
  if (!ctx.trees.shrubs) return;
  const rad = (plot.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const [hw, hd] = [plot.size[0] * 0.5 + HEDGE_OUT_M, plot.size[1] * 0.5 + HEDGE_OUT_M];
  const at = (x: number, z: number): Xz => [
    plot.center[0] + c * x + s * z,
    plot.center[1] - s * x + c * z,
  ];
  const { plazaCenter } = ctx.village;
  const away = (p: Xz): number => Math.hypot(p[0] - plazaCenter[0], p[1] - plazaCenter[1]);
  const far = away(at(0, hd)) > away(at(0, -hd)) ? hd : -hd;
  const n = Math.max(1, Math.floor((hw * 2) / HEDGE_PITCH_M));
  for (let i = 0; i < n; i += 1) {
    const spot = at((i - (n - 1) * 0.5) * HEDGE_PITCH_M, far);
    placePlant(
      ctx,
      {
        id: `hedge_${plot.id}_${i + 1}`,
        kind: 'hedge',
        asset: 'field_hedge',
        farmDressing: { plotId: plot.id, role: 'hedge' },
        alongDeg: plot.facingDeg,
      },
      [spot],
    );
  }
};
