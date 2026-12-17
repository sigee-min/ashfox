import { columnGridIndex } from '../../../../compiler/world/columnTop';
import { parseHexRgbBytes } from '../../../../textures/color';
import { sourceTable } from './surfaceRegistry';
import type { WorldProduct } from '../../../../compiler/world/contract';

type HorizonRgb = readonly [number, number, number];

interface HorizonToneMesh {
  readonly positions: number[];
  readonly normals: number[];
  readonly entries: number[];
  readonly indices: number[];
}

interface HorizonPaletteAppender {
  addColor(rgb: HorizonRgb): number;
}

const isIsolatedQuad = (indices: readonly number[], t: number): boolean => {
  if (t + 5 >= indices.length) return false;
  const a0 = indices[t]!;
  return (
    indices[t + 1] === a0 + 1 &&
    indices[t + 2] === a0 + 2 &&
    indices[t + 3] === a0 &&
    indices[t + 4] === a0 + 2 &&
    indices[t + 5] === a0 + 3
  );
};

const faceCentroid = (
  positions: readonly number[],
  i0: number,
  i1: number,
  i2: number,
  i3: number,
  quad: boolean,
): readonly [number, number, number] => {
  const s = quad ? 0.25 : 1 / 3;
  return [
    (positions[i0 * 3]! +
      positions[i1 * 3]! +
      positions[i2 * 3]! +
      (quad ? positions[i3 * 3]! : 0)) *
      s,
    (positions[i0 * 3 + 1]! +
      positions[i1 * 3 + 1]! +
      positions[i2 * 3 + 1]! +
      (quad ? positions[i3 * 3 + 1]! : 0)) *
      s,
    (positions[i0 * 3 + 2]! +
      positions[i1 * 3 + 2]! +
      positions[i2 * 3 + 2]! +
      (quad ? positions[i3 * 3 + 2]! : 0)) *
      s,
  ];
};

const shadeHorizonFace = (
  natural: ReadonlySet<number>,
  hf: WorldProduct['heightfield'],
  horizon: readonly (number | undefined)[],
  mesh: HorizonToneMesh,
  t: number,
  quad: boolean,
  half: number,
  seaLevel: number,
  rock: number,
  frost: number,
): void => {
  const { positions, normals, entries, indices } = mesh;
  const i0 = indices[t]!;
  if (!natural.has(entries[i0]!)) return;
  const i1 = indices[t + 1]!;
  const i2 = indices[t + 2]!;
  const i3 = quad ? i0 + 3 : i2;
  const [cx, cy, cz] = faceCentroid(positions, i0, i1, i2, i3, quad);
  const isOuter = Math.abs(cx) >= half - 0.5 || Math.abs(cz) >= half - 0.5;
  if ((!isOuter && cy - seaLevel < 32) || cy - seaLevel <= 2.5) return;
  const tint = horizon[hf.biomes[columnGridIndex(hf, cx, cz)]!];
  const tone = tint ?? (cy - seaLevel > 76 && normals[i0 * 3 + 1]! > 0.55 ? frost : rock);
  entries[i0] = tone;
  entries[i1] = tone;
  entries[i2] = tone;
  if (quad) entries[i3] = tone;
};

/** Keep each distant face on one palette texel without slicing cliffs into horizontal bands. */
export const applyHorizonMountainTones = (
  product: WorldProduct,
  mesh: HorizonToneMesh,
  palette: HorizonPaletteAppender,
): void => {
  const { size, seaLevel } = product.heightfield;
  const half = size * 0.5;
  const natural = sourceTable(product).horizon;
  const rock = palette.addColor([94, 103, 112]);
  const frost = palette.addColor([159, 171, 182]);
  const hf = product.heightfield;
  const horizon = hf.biomeProfiles.map((b) =>
    b.climate ? palette.addColor(parseHexRgbBytes(b.horizon)!) : undefined,
  );
  const origIndexCount = mesh.indices.length;

  for (let t = 0; t + 2 < origIndexCount; t += 3) {
    const quad = isIsolatedQuad(mesh.indices, t);
    shadeHorizonFace(natural, hf, horizon, mesh, t, quad, half, seaLevel, rock, frost);
    if (quad) t += 3;
  }
};
