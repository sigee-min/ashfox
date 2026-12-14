import type { RecordEntry } from '../../project/stdlib/records';
import type { BlockTilePx } from '../../settings';
import { sampleMask } from '../shape/mask';
import { parseHexRgbBytes } from '../color';
import { computeHeightCavityAo, wornRoughness } from '../procedural/noise';
type Leaf = RecordEntry<'leaf_texture'>['value'];
export const LEAF_TILE_PX = 16;
const NEIGHBORS_8: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const averageTileNeighborRgb = (
  snap: Uint8Array,
  x: number,
  y: number,
): readonly [number, number, number] | null => {
  let [sr, sg, sb, count] = [0, 0, 0, 0];
  for (const [dx, dy] of NEIGHBORS_8) {
    const nx = (x + dx + LEAF_TILE_PX) & (LEAF_TILE_PX - 1);
    const ny = (y + dy + LEAF_TILE_PX) & (LEAF_TILE_PX - 1);
    const off = (ny * LEAF_TILE_PX + nx) * 4;
    if (snap[off + 3]! === 0 && snap[off]! === 0 && snap[off + 1]! === 0 && snap[off + 2]! === 0) {
      continue;
    }
    sr += snap[off]!;
    sg += snap[off + 1]!;
    sb += snap[off + 2]!;
    count += 1;
  }
  return count > 0
    ? [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)]
    : null;
};

const dilateTileTransparentRgb = (tileRgba: Uint8Array): void => {
  const snap = new Uint8Array(tileRgba.length);
  for (let pass = 0; pass < 4; pass += 1) {
    snap.set(tileRgba);
    for (let y = 0; y < LEAF_TILE_PX; y += 1) {
      for (let x = 0; x < LEAF_TILE_PX; x += 1) {
        const off = (y * LEAF_TILE_PX + x) * 4;
        if (snap[off + 3]! > 0) continue;
        const avg = averageTileNeighborRgb(snap, x, y);
        if (!avg) continue;
        tileRgba[off] = avg[0];
        tileRgba[off + 1] = avg[1];
        tileRgba[off + 2] = avg[2];
      }
    }
  }
};

const levels = [0, 0.38, 0.72, 1, 0.5, 0.9];
const cell = (leaf: Leaf, x: number, y: number) => {
  const n = leaf.cluster_layout.length;
  x = Math.floor((x * n) / 16);
  y = Math.floor((y * n) / 16);
  if (leaf.transform === 'transpose') return leaf.cluster_layout[x]![y]!;
  return leaf.cluster_layout[leaf.transform === 'flip' ? n - 1 - y : y]![
    leaf.transform === 'mirror' ? n - 1 - x : x
  ]!;
};
export const leafHeight = (leaf: Leaf, u: number, v: number) => {
  const key = cell(
    leaf,
    Math.floor((u - Math.floor(u)) * 16),
    Math.floor((v - Math.floor(v)) * 16),
  );
  return levels['dmlhgb'.indexOf(key)] ?? 0;
};
export const bakeLeaf = (leaf: Leaf, size: BlockTilePx) => {
  const colors = leaf.ramp.map((c) => parseHexRgbBytes(c)!);
  const tile = new Uint8Array(16 * 16 * 4);
  const depth = new Float32Array(256);
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const k = 'dmlhgb'.indexOf(cell(leaf, x, y));
      if (k < 0) continue;
      const index = y * 16 + x;
      tile.set(colors[k]!, index * 4);
      tile[index * 4 + 3] = 255;
      depth[index] = levels[k]!;
    }
  dilateTileTransparentRgb(tile);
  return expand(leaf, size, tile, depth);
};
const expand = (leaf: Leaf, size: BlockTilePx, tile: Uint8Array, depth: Float32Array) => {
  const n = size / 16;
  const shape =
    leaf.shape === 'rect'
      ? { kind: 'rect' as const, x: 0, y: 0, width: n, height: n }
      : { kind: 'ellipse' as const, cx: n / 2, cy: n / 2, rx: n / 2, ry: n / 2 };
  const mask = sampleMask(
    [{ id: 'leaf', mode: 'add', mirror: 'none', step: [0, 0], count: 1, shape }],
    n,
    n,
    1,
  );
  if (!mask.ok) throw new Error(mask.message);
  const rgba = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const k = Math.floor(y / n) * 16 + Math.floor(x / n);
      const i = y * size + x;
      rgba.set(tile.subarray(k * 4, k * 4 + 4), i * 4);
      if (mask.bits[(y % n) * n + (x % n)] === '0') rgba[i * 4 + 3] = 0;
      height[i] = depth[k]!;
      roughness[i] = wornRoughness(
        leaf.roughness.base + leaf.roughness.from_height * height[i]!,
        height[i]!,
      );
    }
  const ao = computeHeightCavityAo(height, size, 1);
  for (let i = 0; i < height.length; i++) height[i] = height[i]! * leaf.relief;
  return {
    size,
    rgba,
    height,
    roughness,
    ao,
    metallic: leaf.metallic,
    reliefDepthM: leaf.relief,
    regions: new Array<string>(size * size).fill('leaf'),
    authored: { height: true, roughness: true },
  };
};
