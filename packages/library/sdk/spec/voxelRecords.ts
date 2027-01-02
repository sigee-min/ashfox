import type { RegionalVoxelDirectory, RegionalLayer } from './regionalIndex';
import {
  checkVoxel,
  regionalVoxelSection,
  type VoxelTrimTables,
  type VoxelTileBounds,
  type VoxelInput,
} from './regionalVoxels';

interface VoxelRecordAbi {
  memory: { readonly buffer: ArrayBuffer; grow(delta: number): number };
  reserve(size: number): number;
  palette(base: number, first: number): number;
  summary(): number;
  grid(
    id: number,
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    bx: number,
    by: number,
    bz: number,
    collect: number,
  ): number;
  refused(): number;
  check_pages(): number;
  placement(): number;
}

class VoxelPageError extends Error {
  constructor(
    message: string,
    readonly intrinsic: boolean,
  ) {
    super(message);
  }
}

function voxelPageResult(abi: VoxelRecordAbi, result: number, owner?: string) {
  if (result !== -11 && result !== -12) return voxelResult(result);
  const row = new Float64Array(abi.memory.buffer, abi.refused(), 10);
  const placement = BigInt(row[8]!) + (BigInt(row[9]!) << 32n);
  const name = owner ?? (placement ? 'placement ' + placement : 'terrain');
  if (result === -12)
    throw new VoxelPageError(
      `${name} brick [${row.subarray(0, 3)}] missing sky sample [${row.subarray(3, 6)}]`,
      true,
    );
  const stage = ['reservation', 'meshing', 'edge finishing'][row[4]!];
  const limit = row[7] === 0;
  const units = row[7] === 2 ? 'transaction pages' : 'records';
  throw new VoxelPageError(
    `${name} tile ${row[3]} brick [${row.subarray(0, 3)}] during ${stage} needs ${limit ? 'at least ' : ''}${row[5]} ${units}, ` +
      (limit
        ? `page budget ${row[6]}. Reduce exposed faces or spread detail across bricks.`
        : `${row[6]} available in the resident pool.`),
    limit,
  );
}

function voxelResult(value: number) {
  if (value < 0) throw new Error('Voxel operation refused (' + value + ')');
  return value;
}
function voxelRange(length: number, offset: number, size: number, align: number) {
  return offset >= 0 && size >= 0 && offset % align === 0 && offset + size <= length;
}
function voxelInput<T extends VoxelRecordAbi>(abi: T, data: Uint8Array | DataView) {
  const offset = voxelResult(abi.reserve(data.byteLength));
  const buffer = abi.memory.buffer;
  checkVoxel(voxelRange(buffer.byteLength, offset, data.byteLength, 1));
  new Uint8Array(buffer, offset, data.byteLength).set(
    data instanceof Uint8Array
      ? data
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  );
  return abi;
}

function voxelWords(abi: VoxelRecordAbi, offset: number, count: number) {
  const buffer = abi.memory.buffer;
  checkVoxel(voxelRange(buffer.byteLength, offset, count * 4, 4));
  return new Uint32Array(buffer, offset, count);
}
function voxelPlacement(abi: VoxelRecordAbi, data: DataView) {
  const offset = voxelResult(voxelInput(abi, data).placement());
  const w = voxelWords(abi, offset, 6);
  return {
    id: BigInt(w[0]!) | (BigInt(w[1]!) << 32n),
    yaw: w[2]!,
    x: w[3]! | 0,
    y: w[4]! | 0,
    z: w[5]! | 0,
  };
}

interface VoxelPaletteSummary {
  id: number;
  fractions: Uint32Array;
  faces: Uint32Array;
  refs: Uint32Array;
  ends: Uint32Array;
  boxes: Uint32Array;
}
type VoxelPaletteVisitor = (summary: VoxelPaletteSummary) => void;

function voxelPalette(
  abi: VoxelRecordAbi,
  data: DataView,
  d: RegionalVoxelDirectory,
  base: number,
  first: number,
  surfaces: readonly RegionalLayer[],
  visit?: VoxelPaletteVisitor,
) {
  const id = voxelResult(voxelInput(abi, data).palette(base, first));
  const offset = voxelResult(abi.summary());
  const counts = voxelWords(abi, offset, 4);
  const faces = counts[0]!,
    states = counts[1]!,
    ranks = counts[2]!,
    total = counts[3]!;
  checkVoxel(faces <= 2048 && states <= 65535 && ranks <= 63 && total <= states * 64);
  const fractions = voxelWords(abi, offset + 16, ranks);
  const rows = voxelWords(abi, fractions.byteOffset + fractions.byteLength, faces * 3);
  const layers = new Set<number>();
  for (let i = 0; i < faces; i++) {
    const material = d.materials[rows[i * 3]!]!,
      rule = rows[i * 3 + 2]!;
    checkVoxel(material && rows[i * 3 + 1]! < d.uv.length);
    if (rule <= 1 && material.layer != null) {
      checkVoxel((!d.size && rule === 1) === !!surfaces[material.layer]?.plantBounds);
      layers.add(material.layer);
    }
    checkVoxel(
      rule === 0xffffffff
        ? d.size !== undefined
        : material.tint
          ? rule === 2 + parseInt(material.tint.slice(1), 16)
          : rule <= 1,
    );
  }
  const refs = voxelWords(abi, rows.byteOffset + rows.byteLength, states * 3);
  const ends = voxelWords(abi, refs.byteOffset + refs.byteLength, states);
  const boxes = voxelWords(abi, ends.byteOffset + ends.byteLength, total * 12);
  let start = 0;
  for (const [slot, end] of ends.entries()) {
    const i = slot * 3;
    checkVoxel(start <= end && end <= total && end - start <= 64);
    checkVoxel(
      start === end
        ? refs[i + 2] === 0xffffffff && d.blocks?.[refs[i]!] && refs[i + 1]! < 64
        : refs[i + 2]! < d.materials.length &&
            refs[i]! < d.collisions.length &&
            refs[i + 1]! < d.transmissions.length,
    );
    start = end;
  }
  checkVoxel(start === total);
  for (let i = 0; i < boxes.length; i += 12)
    for (let j = i + 6; j < i + 12; j++) checkVoxel(boxes[j]! < faces);
  // Visit before any further WASM calls can invalidate the views.
  visit?.({ id, fractions, faces: rows, refs, ends, boxes });
  return { id, refs: refs.slice(), layers };
}

function voxelCarriers(trim: VoxelTrimTables) {
  const pending = new Map<string, Set<number>>();
  for (const table of trim.values())
    for (const row of table.rows)
      for (const [x, y, z] of row.cells) {
        const key = [x >> 4, y >> 4, z >> 4].join();
        if (!pending.has(key)) pending.set(key, new Set());
        pending.get(key)!.add((x & 15) + 16 * (z & 15) + 256 * (y & 15));
      }
  return {
    wants: (at: readonly number[]) => pending.has(at.join()),
    check(abi: VoxelRecordAbi, at: readonly number[], occupied: number) {
      if (!pending.size) return;
      const key = at.join(),
        words = voxelWords(abi, occupied, 128);
      for (const j of pending.get(key) ?? []) checkVoxel(words[j >> 5]! & (1 << (j & 31)));
      pending.delete(key);
    },
    finish: () => checkVoxel(!pending.size),
  };
}

/** Whether the grid check an earlier read passed still stands. Only a carrier check needs the
 * occupancy of that grid again. */
function knownFact(
  known: ReadonlySet<number> | undefined,
  fact: number,
  carriers: ReturnType<typeof voxelCarriers>,
  at: readonly number[],
) {
  return !!known?.has(fact) && !carriers.wants(at);
}

/** Whether an earlier brick of this read checked the same slice with the same palette. */
function repeatedSlice(checked: Set<number>, key: number) {
  const repeated = checked.has(key);
  checked.add(key);
  return repeated;
}

/** The envelope owns external references and bounds. Only Rust decodes the records. */
function readVoxelRecords(
  abi: VoxelRecordAbi,
  input: VoxelInput & { verifyPages?: string },
  layers: readonly RegionalLayer[],
  tile?: VoxelTileBounds,
  base = 0,
  visit?: VoxelPaletteVisitor,
) {
  const section = regionalVoxelSection(input, layers.length, !!tile);
  const { directory: d, slice, passed } = section;
  const palettes = new Map<number, ReturnType<typeof voxelPalette>>();
  const checked = new Set<number>();
  const carriers = voxelCarriers(section.trim);
  const edge = (n: number) => Math.min(16, Math.max(0, n));
  const originX = tile ? tile.x * tile.side : 0;
  const originZ = tile ? tile.z * tile.side : 0;
  // A ground section starts with the fixed world half-tick table.
  let dictionary = tile ? -2 : -1;
  for (const [i, { at, palette, grid }] of d.bricks.entries()) {
    let row = palettes.get(palette);
    if (!row) {
      row = voxelPalette(abi, slice(palette), d, base, dictionary, layers, visit);
      if (!tile) dictionary = row.id;
      palettes.set(palette, row);
    }
    if (input.selected?.has(i) === false) continue;
    const fact = input.data.length + i;
    passed.add(fact);
    if (knownFact(input.known, fact, carriers, at)) {
      slice(grid);
      continue;
    }
    const x = 16 * at[0],
      y = 16 * at[1],
      z = 16 * at[2];
    const dx = originX - x,
      dz = originZ - z;
    // Whole interior bricks often share one bedrock slice and palette.
    const covers = tile && dx <= 0 && dz <= 0 && dx + tile.side >= 16 && dz + tile.side >= 16;
    if (covers && repeatedSlice(checked, palette * input.data.length + grid)) continue;
    const occupied = voxelResult(
      voxelInput(abi, slice(grid)).grid(
        row.id,
        edge(dx),
        tile ? 0 : edge(-y),
        edge(dz),
        edge(dx + (tile?.side ?? d.size![0])),
        tile ? 16 : edge(d.size![1] - y),
        edge(dz + (tile?.side ?? d.size![2])),
        ...at,
        Number(input.verifyPages !== undefined),
      ),
    );
    carriers.check(abi, at, occupied);
  }
  carriers.finish();
  if (input.verifyPages !== undefined) voxelPageResult(abi, abi.check_pages(), input.verifyPages);
  return { ...section, palettes };
}
export {
  readVoxelRecords,
  voxelResult,
  voxelInput,
  voxelRange,
  voxelPlacement,
  voxelPageResult,
  VoxelPageError,
};
export type { VoxelRecordAbi, VoxelPaletteSummary };
