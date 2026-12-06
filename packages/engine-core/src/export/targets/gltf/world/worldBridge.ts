import type { WorldCompiledBridge, WorldProduct } from '../../../../compiler/world/contract';
import { bridgeDeckHeightAt } from '../../../../compiler/world/bridgeDeck';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { atlasTileIndex } from './worldAtlas';
import {
  archBayCount,
  archSoffitDropAt,
  emitApproachApron,
  emitArchSegmentWalls,
  emitTimberBalustradeSegment,
  type BridgeBasis,
  type BridgeLayers,
  type Pt3,
} from './worldBridgeArch';
import {
  emitDeckTopAndSoffit,
  emitEndCap,
  emitMasonrySupport,
  emitParapetSide,
  emitTimberBent,
} from './worldBridgePart';
import type { TerrainMeshBuffers } from './worldBuffer';

const DECK_SEG_M = 1.0;

const LAYER_COBBLE = atlasTileIndex('cobble_road');
const LAYER_ARCH = atlasTileIndex('bridge_arch');
const LAYER_TIMBER = atlasTileIndex('bridge_timber');
const LAYER_CONCRETE = atlasTileIndex('concrete_slab');

const BRIDGE_LAYERS: Readonly<Record<WorldCompiledBridge['style'], BridgeLayers>> = {
  arch: { deck: LAYER_COBBLE, masonry: LAYER_ARCH, trim: LAYER_ARCH, footing: LAYER_ARCH },
  timber: { deck: LAYER_TIMBER, masonry: LAYER_TIMBER, trim: LAYER_TIMBER, footing: LAYER_ARCH },
  girder: {
    deck: LAYER_CONCRETE,
    masonry: LAYER_CONCRETE,
    trim: LAYER_CONCRETE,
    footing: LAYER_ARCH,
  },
  ford: { deck: LAYER_COBBLE, masonry: LAYER_COBBLE, trim: LAYER_COBBLE, footing: LAYER_ARCH },
};

const BRIDGE_THICK: Readonly<Record<WorldCompiledBridge['style'], number>> = {
  arch: 0.62,
  timber: 0.45,
  girder: 0.72,
  ford: 0.35,
};

const inBounds = (mx: number, mz: number, ox: number, oz: number, spanM: number): boolean =>
  mx >= ox && mx < ox + spanM && mz >= oz && mz < oz + spanM;

const deckPointAt = (bridge: WorldCompiledBridge, b: BridgeBasis, t: number): Pt3 => {
  const along = (t - 0.5) * bridge.span;
  const [x, z] = [b.cx + b.dx * along, b.cz + b.dz * along];
  return [x, bridgeDeckHeightAt(bridge, x, z), z];
};

const sampleBedElevation = (wx: number, wz: number, product: WorldProduct): number =>
  sampleGridBilinear(
    product.heightfield.heights,
    product.heightfield.gridSize,
    product.heightfield.size,
    wx,
    wz,
  ) - 1.2;

const supportParamList = (bridge: WorldCompiledBridge): readonly number[] => {
  const midCount =
    bridge.style === 'arch'
      ? archBayCount(bridge.span) - 1
      : bridge.span >= 18
        ? 2
        : bridge.span >= 9
          ? 1
          : 0;
  return [
    0.03,
    ...Array.from({ length: midCount }, (_, k) => 0.06 + (0.88 * (k + 1)) / (midCount + 1)),
    0.97,
  ];
};

const emitBridgeSupports = (
  bridge: WorldCompiledBridge,
  b: BridgeBasis,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  halfW: number,
  product: WorldProduct,
): void => {
  if (bridge.style === 'ford') return;
  for (const t of supportParamList(bridge)) {
    const pt = deckPointAt(bridge, b, t);
    if (!inBounds(pt[0], pt[2], originX, originZ, spanM)) continue;
    const bedY = sampleBedElevation(pt[0], pt[2], product);
    const topY = pt[1] - b.thick;
    if (bridge.style === 'timber') emitTimberBent(buf, b, pt[0], pt[2], halfW, bedY, topY);
    else
      emitMasonrySupport(
        buf,
        b,
        pt[0],
        pt[2],
        halfW,
        bedY,
        topY,
        t > 0.08 && t < 0.92,
        bridge.style,
      );
  }
  for (const endSign of [-1, 1] as const) {
    const pt = deckPointAt(bridge, b, endSign < 0 ? 0 : 1);
    if (inBounds(pt[0], pt[2], originX, originZ, spanM)) {
      emitApproachApron(bridge, b, buf, endSign, pt, halfW, product);
    }
  }
};

const emitSpanSegment = (
  bridge: WorldCompiledBridge,
  b: BridgeBasis,
  buf: TerrainMeshBuffers,
  i: number,
  segments: number,
  segLen: number,
  halfW: number,
  full3d: boolean,
): void => {
  const [tA, tE] = [i / segments, (i + 1) / segments];
  const [a, e] = [deckPointAt(bridge, b, tA), deckPointAt(bridge, b, tE)];
  const slope = (e[1] - a[1]) / segLen;
  emitDeckTopAndSoffit(
    buf,
    b,
    a,
    e,
    bridge.width,
    segLen,
    slope,
    full3d && bridge.style !== 'arch',
  );
  if (!full3d || bridge.style === 'ford') return;
  if (bridge.style === 'arch') {
    emitArchSegmentWalls(
      buf,
      b,
      a,
      e,
      archSoffitDropAt(bridge.span, b.thick, tA),
      archSoffitDropAt(bridge.span, b.thick, tE),
      bridge.width,
      segLen,
    );
  }
  if (bridge.style === 'timber') {
    emitTimberBalustradeSegment(buf, b, a, e, halfW, segLen, i % 2 === 0 || i === segments - 1);
  } else {
    emitParapetSide(buf, b, a, e, 1, halfW, segLen, slope, bridge.style !== 'arch');
    emitParapetSide(buf, b, a, e, -1, halfW, segLen, slope, bridge.style !== 'arch');
  }
  if (i === 0) emitEndCap(buf, b, a, halfW, -1, bridge.style !== 'timber');
  if (i === segments - 1) emitEndCap(buf, b, e, halfW, 1, bridge.style !== 'timber');
};

/** Emits 3D bridge geometry when `product` is given, or profile-aligned deck quads otherwise. */
export const emit3dBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: TerrainMeshBuffers,
  originX: number,
  originZ: number,
  spanM: number,
  product?: WorldProduct,
): void => {
  const halfW = bridge.width * 0.5;
  const full3d = product !== undefined;
  const b: BridgeBasis = {
    cx: bridge.position[0],
    cz: bridge.position[2],
    dx: bridge.direction[0],
    dz: bridge.direction[1],
    nx: -bridge.direction[1],
    nz: bridge.direction[0],
    px: -bridge.direction[1] * halfW,
    pz: bridge.direction[0] * halfW,
    thick: BRIDGE_THICK[bridge.style],
    layers: BRIDGE_LAYERS[bridge.style],
  };
  const segments = Math.max(2, Math.ceil(bridge.span / DECK_SEG_M));
  const segLen = bridge.span / segments;
  for (let i = 0; i < segments; i += 1) {
    const mid = deckPointAt(bridge, b, (i + 0.5) / segments);
    if (!inBounds(mid[0], mid[2], originX, originZ, spanM)) continue;
    emitSpanSegment(bridge, b, buf, i, segments, segLen, halfW, full3d);
  }
  if (full3d) emitBridgeSupports(bridge, b, buf, originX, originZ, spanM, halfW, product);
};
