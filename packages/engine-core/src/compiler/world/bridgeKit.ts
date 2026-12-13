import { WORLD_BRIDGE_MAX_DIMENSION, WORLD_BRIDGE_MAX_STAMPS } from '../../project/world/limits';
import { bridgeKitAlias } from '../../project/world/contract';
import { computeBridgePierIndices } from './bridgeSynth';
import type { WorldCompiledBridge, WorldHeightfield } from './contract';
import type { WorldKitStamp } from './contractCivil';
import { kitStampAt, type KitLookup } from './kitStamp';
import { sampleVoxelColumnElevation } from './noise';

/** Named `export design` slices every `bridge_<style>` kit structure authors. */
type BridgeKitDesign =
  | 'abutment'
  | 'pier_cap'
  | 'pier_shaft'
  | 'deck_slice'
  | 'arch_haunch'
  | 'railing'
  | 'railing_lantern';

interface BridgeKitCtx {
  readonly bridge: WorldCompiledBridge;
  /** Voxel terrain top (surface Y) of the column at world `(wx, wz)`. */
  readonly groundAt: (wx: number, wz: number) => number;
  readonly dx: number;
  readonly dz: number;
  readonly span: number;
  readonly widthBlocks: number;
  readonly deckY: number;
  readonly halfSpan: number;
  readonly acrossStart: number;
  readonly pierIndices: readonly number[];
  readonly pierSet: ReadonlySet<number>;
  readonly put: (
    design: BridgeKitDesign,
    x: number,
    y: number,
    z: number,
    count?: number,
    grounded?: boolean,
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
  if (span * widthBlocks > WORLD_BRIDGE_MAX_STAMPS) reject(bridge.name, stampLimit);
  return { span, widthBlocks };
};

/**
 * Repeats 1 m slices from under the deck down into the voxel bank or bed (one block below its
 * surface): bank abutments are `abutment` all the way, river piers a `pier_cap` over repeated
 * `pier_shaft`s.
 */
const emitPier = (ctx: BridgeKitCtx, k: number, wx: number, wz: number): void => {
  const bedY = ctx.groundAt(wx + 0.5, wz + 0.5);
  const top = ctx.deckY - 2;
  const isAbutment = k === 0 || k === ctx.span - 1;
  const base = Math.min(top, bedY - 1);
  if (isAbutment) ctx.put('abutment', wx, base, wz, top - base + 1, true);
  else {
    if (base < top) ctx.put('pier_shaft', wx, base, wz, top - base, true);
    ctx.put('pier_cap', wx, top, wz, 1, base === top);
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
  const along = k - ctx.halfSpan;
  const across = ctx.acrossStart + a;
  const wx = Math.round(bridge.position[0] + dx * along - dz * across);
  const wz = Math.round(bridge.position[2] + dz * along + dx * across);
  ctx.put('deck_slice', wx, deckY - 1, wz);
  const isPier = ctx.pierSet.has(k);
  const isSide = a === 0 || a === ctx.widthBlocks - 1;
  if (isPier && (bridge.style !== 'timber' || isSide)) emitPier(ctx, k, wx, wz);
  else if (bridge.style === 'arch' && !isPier && isHaunchCell(k, ctx.pierIndices)) {
    ctx.put('arch_haunch', wx, deckY - 2, wz);
  }
  if (bridge.style === 'ford' || !isSide) return;
  ctx.put('railing', wx, deckY, wz);
  if (isPier) ctx.put('railing_lantern', wx, deckY + 1, wz);
};

/** Expands one planned cardinal bridge into its `bridge_<style>` kit slices along the span. */
const expandBridgeKit = (
  bridge: WorldCompiledBridge,
  groundAt: BridgeKitCtx['groundAt'],
  put: BridgeKitCtx['put'],
  reject: RejectPlan,
): void => {
  const { span, widthBlocks } = checkBridgeDimensions(bridge, reject);
  const pierIndices = computeBridgePierIndices(span, bridge.style);

  const ctx: BridgeKitCtx = {
    bridge,
    groundAt,
    dx: Math.round(bridge.direction[0]),
    dz: Math.round(bridge.direction[1]),
    span,
    widthBlocks,
    deckY: bridge.deckY ?? Math.round(bridge.position[1]),
    halfSpan: Math.floor(span * 0.5),
    acrossStart: -Math.floor(widthBlocks * 0.5),
    pierIndices,
    pierSet: new Set(pierIndices),
    put,
  };
  for (let k = 0; k < span; k += 1) {
    for (let a = 0; a < widthBlocks; a += 1) emitBridgeCell(ctx, k, a);
  }
};

const stampLimit = `at most ${WORLD_BRIDGE_MAX_STAMPS} bridge kit stamps per world`;

/** Count the same vertical runs we emit, without allocating stamps or resolving kits. */
const checkStampBudget = (
  bridges: readonly WorldCompiledBridge[],
  groundAt: BridgeKitCtx['groundAt'],
  reject: RejectPlan,
) => {
  let left = WORLD_BRIDGE_MAX_STAMPS;
  for (const bridge of bridges) {
    expandBridgeKit(
      bridge,
      groundAt,
      (_design, _x, y, _z, count = 1) => {
        if (!Number.isSafeInteger(y) || !Number.isSafeInteger(count) || count < 1 || count > left)
          reject(bridge.name, stampLimit);
        left -= count;
      },
      reject,
    );
  }
};

/**
 * Stamps every compiled bridge from its imported `bridge_<style>` kit on the final voxel
 * terrain (the same column elevation chunk meshing samples), so abutments and piers reach the
 * banks and river bed they stand on.
 */
export const attachBridgeKits = (
  bridges: readonly WorldCompiledBridge[],
  hf: Pick<WorldHeightfield, 'heights' | 'size' | 'gridSize' | 'chunkSize'>,
  kit: KitLookup,
  reject: RejectPlan,
): readonly WorldCompiledBridge[] => {
  const groundAt = (wx: number, wz: number): number =>
    sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, wx, wz);
  checkStampBudget(bridges, groundAt, reject);
  return bridges.map((bridge) => {
    const alias = bridgeKitAlias(bridge.style);
    const out: WorldKitStamp[] = [];
    expandBridgeKit(
      bridge,
      groundAt,
      (design, x, y, z, count = 1, grounded = false) => {
        const ref = kit(`${alias}.${design}`);
        for (let i = 0; i < count; i++) {
          const stamp = kitStampAt(hf, ref, x, y + i, z, bridge.cardinalDeg ?? 0);
          out.push(grounded && i === 0 ? { ...stamp, grounded: true } : stamp);
        }
      },
      reject,
    );
    return { ...bridge, kit: out };
  });
};
