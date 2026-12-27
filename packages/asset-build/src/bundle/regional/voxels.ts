import { createHash } from 'node:crypto';
import type {
  RegionalHeader,
  RegionalPlacement,
  RegionalTileRecord,
  RegionalVoxelDirectory as Directory,
} from '../../../../library/sdk/spec/regionalIndex';
import { BuildFailure } from '../contract';

import {
  voxelIndex,
  checkVoxel as check,
  voxelVector as vector,
  regionalVoxelSection,
  type VoxelTileBounds as Tile,
} from '../../../../library/sdk/spec/regionalVoxels';

function paletteStates(data: DataView, tables: Directory) {
  let p = 0;
  const byte = () => data.getUint8(p++);
  const short = () => {
    p += 2;
    return data.getUint16(p - 2, true);
  };
  const word = () => {
    p += 4;
    return data.getUint32(p - 4, true);
  };
  const fractions = byte();
  check(fractions <= 63);
  let last = 0;
  for (let i = 0; i < fractions; i++) {
    const n = data.getFloat32(p, true);
    check(last < n && n < 1);
    last = n;
    p += 4;
  }
  const faces = short();
  check(faces <= 2048);
  for (let i = 0; i < faces; i++) {
    const material = tables.materials[word()];
    check(material && word() < tables.uv.length);
    const rule = word();
    check(material.tint ? rule === 2 + parseInt(material.tint.slice(1), 16) : rule <= 1);
  }
  const states = short();
  for (let i = 0; i < states; i++) {
    check(word() < tables.collisions.length && word() < tables.transmissions.length);
    const count = byte();
    check(count > 0 && count <= 64);
    const boxes: number[][] = [];
    for (let j = 0; j < count; j++) {
      const b = Array.from({ length: 6 }, byte);
      check(b.every((n) => n <= fractions || n === 64));
      check([0, 1, 2].every((a) => b[a]! < b[a + 3]!));
      check(!boxes.some((c) => [0, 1, 2].every((a) => c[a]! < b[a + 3]! && b[a]! < c[a + 3]!)));
      boxes.push(b);
      for (let k = 0; k < 6; k++) check(short() < faces);
    }
  }
  check(p === data.byteLength);
  return states;
}

function checkGrid(
  cells: DataView,
  states: number,
  at: readonly number[],
  tile?: Tile,
  size?: readonly number[],
) {
  check(cells.byteLength === 512 + 4096 * 2);
  const [x, y, z] = at.map((n) => 16 * n);
  let occupied = false;
  for (let i = 0; i < 4096; i++) {
    const state = cells.getUint16(512 + i * 2, true);
    check(state <= states && ((cells.getUint8(i >> 3) >> (i & 7)) & 1) === Number(state !== 0));
    if (!state) continue;
    occupied = true;
    const wx = x! + (i & 15),
      wz = z! + ((i >> 4) & 15);
    if (tile) check(Math.floor(wx / tile.side) === tile.x && Math.floor(wz / tile.side) === tile.z);
    else
      check(
        voxelIndex(wx, size![0]!) &&
          voxelIndex(y! + (i >> 8), size![1]!) &&
          voxelIndex(wz, size![2]!),
      );
  }
  check(occupied);
}
function decode(bytes: Uint8Array, layers: number, tile?: Tile) {
  const section = regionalVoxelSection(bytes, layers, !!tile);
  const { directory, slice } = section;
  for (const { at, palette, grid } of directory.bricks) {
    const states = paletteStates(slice(palette), directory);
    checkGrid(slice(grid), states, at, tile, directory.size);
  }
  return section;
}

function verified(path: string, run: () => void) {
  try {
    run();
  } catch {
    throw new BuildFailure('quality.gate', `World gate: ${path} has invalid bricks`, 3);
  }
}

export function voxelGate(header: RegionalHeader, read: (path: string) => Uint8Array) {
  const origins = new Map<string, number>();
  const ids = new Set<bigint>();
  for (const model of header.archetypes) {
    const file = model.files.find((f) => f.role === 'bricks.bin');
    if (!file) continue;
    verified(file.path, () => {
      const { directory: d, finish } = decode(
        read(file.path),
        header.arrays.archetype?.layers.length ?? 0,
      );
      check(
        d.anchors &&
          d.anchors.length === model.interior?.props.length &&
          Number.isInteger(d.originY),
      );
      d.anchors.forEach((a, i) => check(a.prop === i && vector(a.cell) && a.loss === 'detach'));
      origins.set(model.id, d.originY!);
      finish();
    });
  }
  return (tile: RegionalTileRecord, bytes: Uint8Array, placements: readonly RegionalPlacement[]) =>
    verified(tile.pack.path, () => {
      const {
        directory: d,
        slice,
        finish,
      } = decode(bytes, header.arrays.terrain.layers.length, {
        x: tile.x,
        z: tile.z,
        side: header.tileBlocks,
      });
      check(d.supportLoss?.prop === 'detach' && d.supportLoss.actor === 'release');
      const placed = placements.filter((p) => p.id.startsWith('lot:'));
      check(d.placements && d.placements.length === placed.length);
      d.placements.forEach(({ id, transform }, i) => {
        const p = placed[i]!;
        const archetype = header.archetypes[p.archetype]!.id;
        check(id === p.id);
        const t = slice(transform);
        const key = t.getBigUint64(0, true);
        check(t.byteLength === 21 && key !== 0n && !ids.has(key));
        check(key === createHash('sha256').update(id).digest().readBigUInt64BE());
        ids.add(key);
        const yaw = t.getUint8(20);
        check(yaw === (4 - p.turn) % 4);
        check(t.getInt32(8, true) === p.x + [-0.5, 0.5, 0.5, -0.5][yaw]!);
        check(t.getInt32(12, true) === p.y + 2 * origins.get(archetype)!);
        check(t.getInt32(16, true) === p.z + [-0.5, -0.5, 0.5, 0.5][yaw]!);
      });
      finish();
    });
}
