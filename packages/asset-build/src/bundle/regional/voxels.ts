import { parseGlbContainer } from '@ashfox/engine-core/exports/atlas';
import { createHash } from 'node:crypto';
import type {
  RegionalHeader,
  RegionalVoxelDirectory,
  RegionalPlacement,
  RegionalTileRecord,
} from '../../../../library/sdk/spec/regionalIndex';
import {
  readVoxelRecords,
  voxelPlacement,
  type VoxelRecordAbi,
} from '../../../../library/sdk/spec/voxelRecords';
import { loadVoxelModule } from '../sdk';
import { BuildFailure } from '../contract';

import {
  checkVoxel as check,
  voxelVector as vector,
  voxelTrimDigest,
  voxelTrimRuns,
  type VoxelDocument,
} from '../../../../library/sdk/spec/regionalVoxels';

let compiled: WebAssembly.Module | undefined;
function validator() {
  compiled ??= new WebAssembly.Module(new Uint8Array(loadVoxelModule()));
  const reject = () => {
    throw new Error('Unexpected voxel upload during validation');
  };
  const instance = new WebAssembly.Instance(compiled, {
    arena: { page: reject, anchor: reject, ready: reject },
  });
  return instance.exports as WebAssembly.Exports & VoxelRecordAbi;
}

function verified(path: string, run: (abi: VoxelRecordAbi) => void) {
  let abi: VoxelRecordAbi;
  try {
    abi = validator();
  } catch (error) {
    throw new BuildFailure(
      'quality.gate',
      `World gate: cannot load ashfox-voxel.wasm: ${String(error)}`,
      3,
    );
  }
  try {
    run(abi);
  } catch {
    throw new BuildFailure('quality.gate', `World gate: ${path} has invalid bricks`, 3);
  }
}

export function voxelInputOf(
  directory: RegionalVoxelDirectory,
  read: (path: string) => Uint8Array,
) {
  const data = directory.packs.flatMap(({ file, ranges }) => {
    const bytes = read(file.path);
    return ranges.map(({ offset, length, sha256 }) => {
      const part = bytes.subarray(offset, offset + length);
      if (
        part.length !== length ||
        'sha256:' + createHash('sha256').update(part).digest('hex') !== sha256
      )
        throw new BuildFailure(
          'quality.gate',
          `World gate: ${file.path} has a broken brick range`,
          3,
        );
      return new DataView(part.buffer, part.byteOffset, part.byteLength);
    });
  });
  return { directory, data };
}
export function voxelGate(header: RegionalHeader, read: (path: string) => Uint8Array) {
  const origins = new Map<string, number>();
  const ids = new Set<bigint>();
  for (const model of header.archetypes) {
    const directory = model.voxels;
    if (!directory) continue;
    verified(model.id, (abi) => {
      const {
        directory: d,
        trim,
        finish,
      } = readVoxelRecords(
        abi,
        voxelInputOf(directory, read),
        header.arrays.archetype?.layers.length ?? 0,
      );
      check(
        d.anchors &&
          d.anchors.length === model.interior?.props.length &&
          Number.isInteger(d.originY),
      );
      d.anchors.forEach((a, i) => check(a.prop === i && vector(a.cell) && a.loss === 'detach'));
      for (const role of ['exterior', 'interior'] as const) {
        const entry = model.files.find((f) => f.role === role + '.glb');
        const table = trim![role];
        check(!!entry === !!table);
        if (!table) continue;
        const doc = parseGlbContainer<VoxelDocument>(read(entry!.path))?.gltf;
        check(doc);
        const { buffer, byteOffset, byteLength } = table.data;
        check(
          createHash('sha256')
            .update(new Uint8Array(buffer, byteOffset, byteLength))
            .digest('hex') === voxelTrimDigest(doc),
        );
        voxelTrimRuns(table, doc);
      }
      origins.set(model.id, d.originY!);
      finish();
    });
  }
  return (
    tile: RegionalTileRecord,
    input: ReturnType<typeof voxelInputOf>,
    placements: readonly RegionalPlacement[],
  ) =>
    verified(tile.pack.path, (abi) => {
      const {
        directory: d,
        slice,
        finish,
      } = readVoxelRecords(abi, input, header.arrays.terrain.layers.length, {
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
        const { id: key, x, y, z, yaw } = voxelPlacement(abi, slice(transform));
        check(key !== 0n && !ids.has(key));
        check(key === createHash('sha256').update(id).digest().readBigUInt64BE());
        ids.add(key);
        check(yaw === (4 - p.turn) % 4);
        check(x === p.x + [-0.5, 0.5, 0.5, -0.5][yaw]!);
        check(y === p.y + 2 * origins.get(archetype)!);
        check(z === p.z + [-0.5, -0.5, 0.5, 0.5][yaw]!);
      });
      finish();
    });
}
