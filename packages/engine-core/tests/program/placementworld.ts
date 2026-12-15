import { parseWorldSource } from '../../src';
import type {
  WorldStructureRef,
  WorldProduct,
  WorldCompiledPlacement,
} from '../../src/compiler/world/contract';
import { testWorldNaturalProps } from '../support/world';
import { compileWithStdLook } from '../support/look';
type Point = WorldCompiledPlacement['position'];
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
export const sites = [
  ['south', 0, -45, -45],
  ['east', 90, 45, -45],
  ['north', 180, -45, 45],
  ['west', 270, 45, 45],
] as const;

export const worldWith = (ref: WorldStructureRef, chunkSize = 64): WorldProduct => {
  const size = chunkSize === 65 ? 195 : 128;
  const aligned = (value: number, width: number) => value + ((size + width) % 2) / 2;
  const houses = sites.map(([facing, degrees, x, z]) => {
    const [w, , d] = ref.size;
    const across = aligned(x, degrees % 180 ? d : w);
    const depth = aligned(z, degrees % 180 ? w : d);
    return `use house_${facing} : house { at = (${across}, ${depth}); facing = ${facing}; }`;
  });
  const source = parseWorldSource(
    `ashfox 1
world frame_probe {
  import "./${ref.id}.ashfox" as house;
  import "../structures/nature/natural_boulder.ashfox" as natural_boulder;
  terrain { size = ${size}u; chunk_size = ${chunkSize}u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 80; elevation = 46; climate = temperate; }
  settlement village {
    at = (0, 0); radius = 45; center = none; infill = false; dressing = low;
    buildings {
      ${houses.join('\n')}
    }
  }
}`,
    'frame_probe.ashfox',
  );
  return compileWithStdLook(source, {
    structures: new Map([['house', ref]]),
    naturalProps: testWorldNaturalProps(source),
    file: 'frame_probe.ashfox',
  });
};

export const regionAt = (world: WorldProduct, [x, y, z]: Point) => {
  const { chunkSize: n, size } = world.heightfield;
  const origin = -size / 2;
  const cx = Math.floor((x - origin) / n);
  const cz = Math.floor((z - origin) / n);
  const ox = origin + cx * n;
  const oz = origin + cz * n;
  const scratch = ensureChunkColumnScratch(null, n * n);
  fillChunkColumnScratch(world, ox, oz, 1, n, scratch);
  return {
    volume: buildChunkVoxelVolume(world, scratch, ox, oz, n, 1, 1, {
      minY: y - 2,
      maxY: y + 7,
    }),
    cx,
    cz,
  };
};
