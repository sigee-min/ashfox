import type { RegionalVoxelDirectory } from './regionalIndex';

function checkVoxel(valid: unknown): asserts valid {
  if (!valid) throw new Error('invalid brick record');
}
const voxelVector = (v: readonly number[]) => v.length === 3 && v.every((n) => (n | 0) === n);
const voxelIndex = (n: number, count: number) => Number.isInteger(n) && n >= 0 && n < count;

function checkVoxelTables(d: RegionalVoxelDirectory, layers: number) {
  for (const { block, layer, tint } of d.materials) {
    checkVoxel(typeof block === 'string' && block.length);
    checkVoxel(
      layer === null ? tint && /^#[0-9a-f]{6}$/.test(tint) : !tint && voxelIndex(layer, layers),
    );
  }
  for (const row of d.uv) checkVoxel(row.length === 6 && row.every(Number.isFinite));
  for (const value of d.transmissions)
    checkVoxel(Number.isFinite(value) && value >= 0 && value <= 1);
  for (const { material, flags } of d.collisions) {
    checkVoxel(voxelIndex(flags, 128));
    checkVoxel(typeof material === 'string' && material.length);
  }
}

interface VoxelTileBounds {
  x: number;
  z: number;
  side: number;
}
function regionalVoxelSection(bytes: Uint8Array, layers: number, terrain: boolean) {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0, true);
  const directory: RegionalVoxelDirectory = JSON.parse(
    new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(4, length + 4)),
  );
  checkVoxelTables(directory, layers);
  if (!terrain)
    checkVoxel(directory.size && voxelVector(directory.size) && directory.size.every((n) => n > 0));
  let pos = 4 + length;
  const data = directory.lengths.map((n) => {
    checkVoxel(Number.isSafeInteger(n) && n > 0 && pos + n <= bytes.length);
    pos += n;
    return new DataView(bytes.buffer, bytes.byteOffset + pos - n, n);
  });
  checkVoxel(pos === bytes.length);
  const used = new Set<number>();
  const slice = (id: number) => {
    checkVoxel(voxelIndex(id, data.length));
    used.add(id);
    return data[id]!;
  };
  const locations = new Set<string>();
  if (terrain)
    for (const m of directory.materials)
      checkVoxel(m.albedo?.length === 3 && m.albedo.every(Number.isFinite));
  const seen = new Set<number>();
  for (const { at, palette, grid, light } of directory.bricks) {
    if (!seen.has(light)) {
      const values = slice(light);
      if (terrain) {
        checkVoxel(values.byteLength === 2 || values.byteLength === 16384);
        for (let i = 0; i < values.byteLength; i += 2)
          checkVoxel(values.getUint16(i, true) <= 8191);
      } else checkVoxel(values.byteLength === 1 || values.byteLength === 4096);
      seen.add(light);
    }
    checkVoxel(voxelVector(at) && !locations.has(at.join()));
    locations.add(at.join());
    slice(palette);
    slice(grid);
  }
  return { directory, slice, finish: () => checkVoxel(used.size === data.length) };
}

export { regionalVoxelSection, checkVoxel, voxelVector };
export type { VoxelTileBounds };
