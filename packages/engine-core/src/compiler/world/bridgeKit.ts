import {
  bridgeStampLimit,
  WORLD_BRIDGE_MAX_DIMENSION,
  WORLD_BRIDGE_MAX_STAMPS,
} from '../../project/world/limits';
import type { StampKits } from './stampKits';
import { computeBridgePierIndices } from './bridgeSynth';
import type { WorldCompiledBridge } from './contract';
import type { WorldKitStamp } from './contractCivil';
import { kitStampAt, type KitLookup } from './kitStamp';
import { columnLevel, type PlacementTerrain } from './placement';
import { axisOffsets } from './bridgeColumns';
import { blockCentre, type ColumnGrid } from './columnGrid';

interface BridgeKitCtx {
  readonly bridge: WorldCompiledBridge;
  readonly slots: StampKits['fort'];
  /** Voxel terrain top (surface Y) of the column at world `(wx, wz)`. */
  readonly groundAt: (wx: number, wz: number) => number;
  readonly dx: number;
  readonly dz: number;
  readonly span: number;
  readonly widthBlocks: number;
  readonly deckY: number;
  readonly along: readonly number[];
  readonly across: readonly number[];
  readonly pierIndices: readonly number[];
  readonly pierSet: ReadonlySet<number>;
  readonly put: (
    piece: NonNullable<BridgeKitCtx['slots']['deck']>,
    x: number,
    y: number,
    z: number,
    count?: number,
  ) => void;
}

type RejectPlan = (name: string, expected: string) => never;

export const checkBridgeDimensions = (bridge: WorldCompiledBridge, reject: RejectPlan) => {
  const span = Math.max(2, Math.round(bridge.span));
  const widthBlocks = bridge.widthBlocks ?? Math.max(1, Math.round(bridge.width));
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= WORLD_BRIDGE_MAX_DIMENSION;
  if (
    !valid(span) ||
    !valid(widthBlocks) ||
    !Number.isSafeInteger(Math.round(bridge.position[0])) ||
    !Number.isSafeInteger(Math.round(bridge.position[2]))
  )
    reject(bridge.name, `safe bridge coordinates and dimensions <= ${WORLD_BRIDGE_MAX_DIMENSION}`);
  if (span * widthBlocks > WORLD_BRIDGE_MAX_STAMPS) reject(bridge.name, bridgeStampLimit);
  return { span, widthBlocks };
};

/**
 * Repeats 1 m slices from under the deck down to the voxel bank or bed (cut into a high bank at the deck
 * surface): bank abutments are `abutment` all the way, river piers a `pier_cap` over repeated
 * `pier_shaft`s.
 */
const emitPier = (ctx: BridgeKitCtx, k: number, wx: number, wz: number): void => {
  const bedY = ctx.groundAt(wx, wz);
  const top = ctx.deckY - 2;
  const isAbutment = k === 0 || k === ctx.span - 1;
  const base = Math.min(top, bedY);
  const { end, pier, cap } = ctx.slots;
  if (isAbutment) ctx.put(end!, wx, base, wz, top - base + 1);
  else if (pier) {
    if (base < top) ctx.put(pier, wx, base, wz, top - base);
    ctx.put(cap!, wx, top, wz);
  }
};

/** Arch haunches spring within the outer 30% of each bay next to its piers. */
const isHaunchCell = (k: number, pierIndices: readonly number[]): boolean => {
  let prevPier = 0;
  let nextPier = pierIndices[pierIndices.length - 1] ?? 1;
  for (let p = 1; p < pierIndices.length; p += 1) {
    if (k <= pierIndices[p]!) {
      prevPier = pierIndices[p - 1]!;
      nextPier = pierIndices[p]!;
      break;
    }
  }
  const localT = (k - prevPier) / Math.max(2, nextPier - prevPier);
  return Math.min(localT, 1 - localT) < 0.3;
};

const emitBridgeCell = (ctx: BridgeKitCtx, k: number, a: number): void => {
  const { bridge, deckY, dx, dz } = ctx;
  const along = ctx.along[k]!;
  const across = ctx.across[a]!;
  const wx = Math.round(bridge.position[0] + dx * along - dz * across);
  const wz = Math.round(bridge.position[2] + dz * along + dx * across);
  const { deck, end, pier, haunch, rail, light } = ctx.slots;
  ctx.put(deck!, wx, deckY - 1, wz);
  const isPier = ctx.pierSet.has(k);
  const isSide = a === 0 || a === ctx.widthBlocks - 1;
  const support = k === 0 || k === ctx.span - 1 ? end : pier;
  if (isPier && (isSide || support?.repeat === 'column')) emitPier(ctx, k, wx, wz);
  else if (haunch && !isPier && isHaunchCell(k, ctx.pierIndices))
    ctx.put(haunch, wx, deckY - 2, wz);
  if (!isSide || !rail) return;
  ctx.put(rail, wx, deckY, wz);
  if (isPier && light) ctx.put(light, wx, deckY + 1, wz);
};

const expandBridgeKit = (
  bridge: WorldCompiledBridge,
  slots: BridgeKitCtx['slots'],
  grid: ColumnGrid,
  groundAt: BridgeKitCtx['groundAt'],
  put: BridgeKitCtx['put'],
  reject: RejectPlan,
): void => {
  const dims = checkBridgeDimensions(bridge, reject);
  const [x, , z] = bridge.position;
  const [dx, dz] = bridge.direction;
  const along = axisOffsets(grid, dims.span, dx ? x : z, dx || dz);
  const across = axisOffsets(grid, dims.widthBlocks, dx ? z : x, dx || -dz);
  const span = along.length,
    widthBlocks = across.length;
  if (span < 2) reject(bridge.name, 'distinct bridge endpoint cells');
  const pierIndices = computeBridgePierIndices(span, bridge.profile.supports);
  const ctx: BridgeKitCtx = {
    bridge,
    slots,
    groundAt,
    dx: Math.round(bridge.direction[0]),
    dz: Math.round(bridge.direction[1]),
    span,
    widthBlocks,
    deckY: bridge.deckY ?? Math.round(bridge.position[1]),
    along,
    across,
    pierIndices,
    pierSet: new Set(pierIndices),
    put,
  };
  for (let k = 0; k < span; k += 1) {
    for (let a = 0; a < widthBlocks; a += 1) emitBridgeCell(ctx, k, a);
  }
};

/** Count the same vertical runs we emit, without allocating stamps or resolving kits. */
const checkStampBudget = (
  bridges: readonly WorldCompiledBridge[],
  kits: StampKits,
  hf: PlacementTerrain,
  groundAt: BridgeKitCtx['groundAt'],
  reject: RejectPlan,
) => {
  let left = WORLD_BRIDGE_MAX_STAMPS;
  for (const bridge of bridges) {
    const slots = kits[bridge.profile.kit]!;
    expandBridgeKit(
      bridge,
      slots,
      hf,
      groundAt,
      (_design, _x, y, _z, count = 1) => {
        if (!Number.isSafeInteger(y) || !Number.isSafeInteger(count) || count < 1 || count > left)
          reject(bridge.name, bridgeStampLimit);
        left -= count;
      },
      reject,
    );
  }
};

/**
 * Stamps every compiled bridge from its resolved kit on the final voxel
 * terrain (the same column elevation chunk meshing samples), so abutments and piers reach the
 * banks and river bed they stand on.
 */
export const attachBridgeKits = (
  bridges: readonly WorldCompiledBridge[],
  kits: StampKits,
  hf: PlacementTerrain,
  kit: KitLookup,
  reject: RejectPlan,
): readonly WorldCompiledBridge[] => {
  const groundAt = (wx: number, wz: number): number =>
    columnLevel(hf, ...blockCentre(hf, [wx, wz]));
  checkStampBudget(bridges, kits, hf, groundAt, reject);
  return bridges.map((bridge) => {
    const out: WorldKitStamp[] = [];
    const slots = kits[bridge.profile.kit]!;
    expandBridgeKit(
      bridge,
      slots,
      hf,
      groundAt,
      (design, x, y, z, count = 1) => {
        if (design === slots.deck && groundAt(x, z) > y + 1)
          reject(bridge.name, 'high bank above deck at cell ' + blockCentre(hf, [x, z]).join(','));
        const ref = kit(design.ref);
        for (let i = 0; i < count; i++) {
          const stamp = kitStampAt(hf, ref, x, y + i, z, bridge.cardinalDeg ?? 0);
          out.push(stamp);
        }
      },
      reject,
    );
    return { ...bridge, kit: out };
  });
};

const lowerBank = (hf: PlacementTerrain, cx: number, cz: number, deck: number) => {
  const lower = (v: number) => Math.floor((v + hf.size / 2) / hf.cellSize);
  for (const i of [lower(cx), lower(cx) + 1]) {
    for (const j of [lower(cz), lower(cz) + 1]) {
      const index = j * hf.gridSize + i;
      hf.heights[index] = Math.min(hf.heights[index]!, deck);
    }
  }
};

/** Lower high banks before measuring any pier. The four interpolation samples
 * belong to the final terrain shared by navigation, placement and meshing. */
export const cutBridgeBanks = (
  bridges: readonly WorldCompiledBridge[],
  kits: StampKits,
  hf: PlacementTerrain,
  reject: RejectPlan,
) => {
  for (const bridge of bridges) {
    const deck = bridge.deckY ?? bridge.position[1];
    const slots = kits[bridge.profile.kit]!;
    expandBridgeKit(
      bridge,
      slots,
      hf,
      () => deck,
      (design, x, _, z) => {
        if (design !== slots.deck) return;
        const [cx, cz] = blockCentre(hf, [x, z]);
        if (Math.max(Math.abs(cx), Math.abs(cz)) >= hf.size / 2)
          reject(bridge.name, 'missing bridge cell ' + [cx, cz].join(','));
        if (columnLevel(hf, cx, cz) <= deck) return;
        lowerBank(hf, cx, cz, deck);
      },
      reject,
    );
  }
};
