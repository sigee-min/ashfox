import { testStructureCatalog } from './look';
import { mergeVirtualLibraryFiles } from '../../src/project/stdlib/imports';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { WorldStructureRef } from '../../src/compiler/world/contract';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { createDirectoryWorkspaceCache } from '../../src/compiler/directory/workspace';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';
import { treeSource } from './stamps';
import { loadStdLibsCached } from './stdlibs';
export const blockDimensions = {
  foyer: [16, 9, 16],
  concourse: [32, 9, 16],
  storey: [16, 5, 16],
  attic: [16, 9, 16],
} as const;

const palette = `palette {
 stone = stone_bricks;
 post = oak_log(axis = y);
 beam = oak_planks;
 pane = glass_pane;
 sill = oak_slab(type = top);
 lamp = lantern(hanging = false);
 entry = oak_door(facing = north, half = lower, hinge = left, open = false);
}`;

const floor = (i: number, width: number, depth: number, height = 4) => `
 floor deck_${i} {
   at = ${i * 5}b; height = ${height}b;
   room unit_${i} {
     from = (1b, 1b); size = (${width - 3}b, ${depth - 3}b); kind = common;
     plinth = stone; wall = stone; floor = beam; ceiling = beam; frame = post;
     interior {
       place records {asset=storage.Cabinet; against=wall; facing=south;}
       place goods {asset=storage.Shelving; against=wall; facing=west;}
       place desk {asset=counter; against=wall; facing=east;}
       place light { asset = hanging; }
     }
   }
   facade unit_${i}.south {
     door { at = center; size = (1b, 2b); block = entry; hinge = left; frame = post; lintel = beam; }
   }
   facade band_${i} {
     on = [unit_${i}.east, unit_${i}.west, unit_${i}.north];
     window { at = center; size = (3b, 2b); y_offset = 1b; glass = pane; sill = sill; lintel = beam; }
   }
 }`;

export const skyline = {
  kiosk: [2, 'shop'],
  deli: [2, 'row_house'],
  suites: [4, 'row_house'],
  offices: [6, 'hall'],
  station: [3, 'hall'],
} as const;

export const skylineSource = (name: keyof typeof skyline) => {
  const [count, role] = skyline[name];
  return `ashfox 1
 structure ${name} {
 import "std/asset/furniture/pendant" as hanging;
 import "std/asset/furniture/counter" as counter;
 import "std/asset/furniture/storage" as storage;
 traits { tags = [${role}]; } size = (12b, ${count * 5}b, 12b);
 ${palette}
 set { at = (3b, 1b, 10b); block = lamp; }
 ${Array.from({ length: count }, (_, i) => floor(i, 12, 12)).join('\n')}
 }`;
};

const blocks = new Map(
  Object.entries(blockDimensions).map(([id, [width, height, depth]]) => {
    const path = 'structures/blocks/' + id + '.ashfox';
    const source = `ashfox 1
 structure ${id} {
 import "std/asset/furniture/pendant" as hanging;
 import "std/asset/furniture/counter" as counter;
 import "std/asset/furniture/storage" as storage;
 size = (${width}b, ${height}b, ${depth}b);
 params { offset = 2; }
 ${
   id === 'storey'
     ? `export design inset { offset: int = 3; }
 export design center { offset: int = 7; }
 export design outset { offset: int = 12; }`
     : ''
 }
 ${palette}
 ${floor(0, width - 2, depth - 2, height - 1)}
 set { at = (offset, 1b, ${depth - 4}b); block = lamp; }
 }`;
    return [path, { path, source }];
  }),
);

const blockFiles = new Map(
  mergeVirtualLibraryFiles([...blocks.values()], loadStdLibsCached(), (path, source) => ({
    path,
    source,
  })).map((file) => [file.path, file]),
);
export const withBasement = (podium: WorldStructureRef, depth: number): WorldStructureRef => {
  if (!podium.grid) throw new Error('Missing structure grid');
  const grid = podium.grid;
  const [w, h, d] = grid.size;
  const size = [w, h + depth, d] as const;
  const voxels = new Int32Array(w * size[1] * d);
  voxels.set(grid.voxels, w * depth * d);
  return {
    ...podium,
    size,
    grid: { ...grid, size, originY: -depth, voxels: publishReadonly(voxels) },
  };
};

const blockCache = createDirectoryWorkspaceCache();
export const compileBlock = (name: string): ReturnType<typeof compileDirectoryStructure> =>
  compileDirectoryStructure(
    blockFiles,
    'structures/blocks/' + name + '.ashfox',
    evaluateStructureQuality,
    [],
    blockCache,
  );

export const readBlock = (logical: string) => {
  if (logical.startsWith('library/')) return loadStdLibsCached().get(logical.slice(8, -7));
  const local = logical.replace(/^assets\//, '');
  if (local === 'structures/trees/urban_street_tree.ashfox') return treeSource('urban_street_tree');
  return blocks.get(local)?.source;
};

export const boulevardProbe = (extent = 320) => {
  const file = 'worlds/avenue.ashfox';
  const unit = parseWorldSource(
    `ashfox 1
 world avenue {
 ${Object.keys(blockDimensions)
   .map((id) => `import "../structures/blocks/${id}.ashfox" as ${id};`)
   .join('\n')}
 import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;
 terrain { size = ${2 * extent + 64}u; chunk_size = 32u; seed = 5010; hydrology { rivers = 0; lakes = false; } }
 region plain { landform = continent; at = (0, 0); radius = ${extent + 20}; elevation = 24; climate = temperate; blend = 20; }
 preview boulevard_day_axis { camera = perspective; azimuth = 180; elevation = 22; zoom = 1; }
 preview sidewalk_eye { camera = perspective; azimuth = 45; elevation = 8; zoom = 2; }
 boulevard spine {
 from = (0, -${extent}); to = (0, ${extent}); lanes = 8; median = planted; sidewalk_width = 5.5;
 crossings = [${extent === 320 ? '120,320,520' : extent}]; frontage_setback = 1.5;
 streetwall { podiums = [concourse, foyer]; variants = [storey.inset, storey.center, storey.outset]; crown = attic; floors = (20, 40); }
 }
 }`,
    file,
  );
  const { structures, trees } = resolveWorldStructures(testStructureCatalog, unit, file, readBlock);
  return { unit, options: { structures, trees, file } };
};
