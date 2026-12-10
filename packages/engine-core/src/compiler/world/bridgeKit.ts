import { bridgeKitAlias } from '../../project/world/contract';
import { computeBridgePierIndices } from './bridgeSynth';
import type { WorldCompiledBridge, WorldHeightfield, WorldStructureRef } from './contract';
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
  readonly facing: WorldKitStamp['facingDeg'];
  readonly halfSpan: number;
  readonly acrossStart: number;
  readonly pierIndices: readonly number[];
  readonly pierSet: ReadonlySet<number>;
  readonly slice: (design: BridgeKitDesign) => WorldStructureRef;
  readonly out: WorldKitStamp[];
}

const put = (ctx: BridgeKitCtx, design: BridgeKitDesign, x: number, y: number, z: number) => {
  ctx.out.push(kitStampAt(ctx.slice(design), x, y, z, ctx.facing));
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
  for (let y = base; y <= top; y += 1) {
    put(ctx, isAbutment ? 'abutment' : y === top ? 'pier_cap' : 'pier_shaft', wx, y, wz);
  }
  const foot = ctx.out.length - (top - base + 1);
  ctx.out[foot] = { ...ctx.out[foot]!, grounded: true };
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
  put(ctx, 'deck_slice', wx, deckY - 1, wz);
  const isPier = ctx.pierSet.has(k);
  const isSide = a === 0 || a === ctx.widthBlocks - 1;
  if (isPier && (bridge.style !== 'timber' || isSide)) emitPier(ctx, k, wx, wz);
  else if (bridge.style === 'arch' && !isPier && isHaunchCell(k, ctx.pierIndices)) {
    put(ctx, 'arch_haunch', wx, deckY - 2, wz);
  }
  if (bridge.style === 'ford' || !isSide) return;
  put(ctx, 'railing', wx, deckY, wz);
  if (isPier) put(ctx, 'railing_lantern', wx, deckY + 1, wz);
};

/** Expands one planned cardinal bridge into its `bridge_<style>` kit slices along the span. */
const expandBridgeKit = (
  bridge: WorldCompiledBridge,
  groundAt: BridgeKitCtx['groundAt'],
  kit: KitLookup,
): readonly WorldKitStamp[] => {
  const span = Math.max(2, Math.round(bridge.span));
  const widthBlocks = bridge.widthBlocks ?? Math.max(1, Math.round(bridge.width));
  const pierIndices = computeBridgePierIndices(span, bridge.style);
  const alias = bridgeKitAlias(bridge.style);
  const ctx: BridgeKitCtx = {
    bridge,
    groundAt,
    dx: Math.round(bridge.direction[0]),
    dz: Math.round(bridge.direction[1]),
    span,
    widthBlocks,
    deckY: bridge.deckY ?? Math.round(bridge.position[1]),
    facing: bridge.cardinalDeg ?? 0,
    halfSpan: Math.floor(span * 0.5),
    acrossStart: -Math.floor(widthBlocks * 0.5),
    pierIndices,
    pierSet: new Set(pierIndices),
    slice: (design) => kit(`${alias}.${design}`),
    out: [],
  };
  for (let k = 0; k < span; k += 1) {
    for (let a = 0; a < widthBlocks; a += 1) emitBridgeCell(ctx, k, a);
  }
  return ctx.out;
};

/**
 * Stamps every compiled bridge from its imported `bridge_<style>` kit on the final voxel
 * terrain (the same column elevation chunk meshing samples), so abutments and piers reach the
 * banks and river bed they stand on.
 */
export const attachBridgeKits = (
  bridges: readonly WorldCompiledBridge[],
  hf: WorldHeightfield,
  kit: KitLookup,
): readonly WorldCompiledBridge[] => {
  const groundAt = (wx: number, wz: number): number =>
    sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, wx, wz);
  return bridges.map((b) => ({ ...b, kit: expandBridgeKit(b, groundAt, kit) }));
};
