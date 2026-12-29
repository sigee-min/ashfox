/** The pack of one tile, its index record and the other files of a generation. */
import {
  checkRegionalSupport,
  REGIONAL_SECTION_ORDER,
  REGIONAL_PACK_BYTES,
  splitRegionalFile,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import type {
  RegionalDecoration,
  RegionalFileRef,
  RegionalOutput,
  RegionalPlacement,
  RegionalRange,
  RegionalTileRecord,
} from '../../../../../../../../packages/library/sdk/spec/regionalIndex';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import { eachProfile } from './columns';
import { COLUMN_FLAG } from './types';
import type { PackedColumns, Placement } from './types';
import type { WalkedTile } from './walk';

interface RegionalFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

const fileRef = ({ path, bytes }: RegionalFile): RegionalFileRef => ({
  path,
  bytes: bytes.length,
  sha256: sha256ByteDigest(bytes),
});

/** A file of the generation, whole or in parts, and what the header says of it. */
export function* output(
  path: string,
  bytes: Uint8Array,
  partBytes?: number,
): Generator<RegionalOutput, RegionalFileRef> {
  const onDisk = splitRegionalFile(path, bytes, partBytes);
  for (const file of onDisk) yield { kind: 'file', ...file };
  const ref = fileRef({ path, bytes });
  if (onDisk.length === 1) return ref;
  return { ...ref, parts: onDisk.map((part) => sha256ByteDigest(part.bytes)) };
}

const encoder = new TextEncoder();

export const jsonLine = (record: unknown): Uint8Array =>
  encoder.encode(`${JSON.stringify(record)}\n`);

const placementRecord = (
  { id, packId, anchor, y, turn, support }: Placement,
  archetypeOf: (packId: string, placement: string) => number,
): RegionalPlacement => {
  checkRegionalSupport(support);
  return { id, support, archetype: archetypeOf(packId, id), x: anchor[0], z: anchor[1], y, turn };
};

/** Lowest and highest tick of a tile and its water levels. */
const heightsOf = (columns: PackedColumns) => {
  let low = Infinity;
  let high = -Infinity;
  const water = new Set<number>();
  for (let at = 0; at < columns.ground.length; at += 1) {
    if (columns.flags[at]! & COLUMN_FLAG.empty) continue;
    const ground = columns.ground[at]!;
    const cover = columns.cover[at]! > 0 ? columns.top[at]! : ground;
    low = Math.min(low, ground);
    high = Math.max(high, ground, cover);
  }
  const { wet } = columns;
  for (let i = 0; i < wet.length; i += 5) {
    water.add(wet[i + 3]!);
    low = Math.min(low, wet[i + 2]!);
    high = Math.max(high, wet[i + 3]!);
  }
  eachProfile(columns, (at, spans) => {
    for (const span of spans) {
      if (span.high !== columns.ground[at]) low = Math.min(low, span.low);
      high = Math.max(high, span.high);
    }
  });
  return { minTick: low, maxTick: high, water: [...water].sort((a, b) => a - b) };
};

export function packVoxels(
  path: string,
  { directory, slices }: NonNullable<WalkedTile['built']['voxels']>,
) {
  const files: RegionalFile[] = [];
  const packs: typeof directory.packs = [];
  for (let i = 0; i < slices.length;) {
    const first = i;
    let size = 0;
    const ranges: RegionalRange[] = [];
    while (i < slices.length && size + slices[i]!.length <= REGIONAL_PACK_BYTES) {
      const slice = slices[i++]!;
      ranges.push({ offset: size, length: slice.length, sha256: sha256ByteDigest(slice) });
      size += slice.length;
    }
    if (first === i) throw new Error('Voxel range exceeds pack capacity');
    const bytes = new Uint8Array(size);
    for (let j = first; j < i; j++) bytes.set(slices[j]!, ranges[j - first]!.offset);
    const file = { path: path + '_' + files.length + '.pack', bytes };
    files.push(file);
    packs.push({ file: fileRef(file), ranges });
  }
  return { files, voxels: { ...directory, packs } };
}

interface PackedTile {
  readonly bricks: RegionalFile[];
  readonly file: RegionalFile;
  readonly record: RegionalTileRecord;
}

export const packTile = (
  walked: WalkedTile,
  neighbours: number,
  archetypeOf: (packId: string, placement?: string) => number,
): PackedTile => {
  const { level, x, z, built, children, placements, decorations } = walked;
  const sections: [string, Uint8Array][] = [['mesh', built.glb]];
  for (const { role, bytes } of built.sidecars) sections.push([role, bytes]);
  if (placements.length > 0) {
    const records = placements.map((placement) => placementRecord(placement, archetypeOf));
    sections.push(['placements', jsonLine(records)]);
  }
  if (decorations.length > 0) {
    const groups: RegionalDecoration[] = decorations.map(({ packId, cells, turns }) => ({
      archetype: archetypeOf(packId),
      cells: Array.from(cells),
      turns: Array.from(turns),
    }));
    sections.push(['decoration', jsonLine(groups)]);
  }
  const order: readonly string[] = REGIONAL_SECTION_ORDER;
  sections.sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
  const bytes = new Uint8Array(sections.reduce((sum, [, part]) => sum + part.length, 0));
  const ranges: Record<string, RegionalRange> = {};
  let offset = 0;
  for (const [name, part] of sections) {
    bytes.set(part, offset);
    ranges[name] = { offset, length: part.length, sha256: sha256ByteDigest(part) };
    offset += part.length;
  }
  const path = `tiles/${level}_${x}_${z}.pack`;
  const file = { path, bytes };
  const packed = built.voxels && packVoxels(`bricks/${x}_${z}`, built.voxels);
  return {
    file,
    bricks: packed?.files ?? [],
    record: {
      voxels: packed?.voxels,
      level,
      x,
      z,
      children,
      neighbours,
      ...heightsOf(built.columns),
      errorTicks: built.errorTicks,
      wayEdgeErrorBlocks: walked.wayEdgeErrorBlocks,
      triangles: built.triangles,
      ...(built.terrainLayers.length ? { terrainLayers: built.terrainLayers } : {}),
      deckIndices: built.deckIndices,
      closing: built.closing,
      placements: placements.length,
      pack:
        sections.length === 1
          ? { path, bytes: offset, sha256: ranges.mesh!.sha256 }
          : fileRef(file),
      sections: ranges,
    },
  };
};
