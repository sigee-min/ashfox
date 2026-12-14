import { treeSource, kitSource } from '../../../../../packages/engine-core/tests/support/stamps';
import assert from 'node:assert/strict';
import {
  livestockFiles,
  livestockImports,
} from '../../../../../packages/engine-core/tests/support/livestock';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileWorld, publishReadonly, type WorldGltfBundle } from '@ashfox/engine-core';
import type { Snapshot } from '../../../../../packages/asset-build/src/bundle/contract';
import { resolveStdLibraryFiles } from '../../../../../packages/asset-build/src/node/stdlib';
import { testPropWorkspace } from '../../../../../packages/engine-core/tests/support/propbundle';

export const PARALLEL_JOBS = String(os.availableParallelism());

export const sha256 = (data: Uint8Array | string): string =>
  crypto
    .createHash('sha256')
    .update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    .digest('hex');

const structureSource = (id: string, w: number, d: number, stone: string): string =>
  `ashfox 1
structure ${id} { import "std/asset/furniture/pendant" as hanging;
  size = (${w}b, 5b, ${d}b);
  data_version = 3955;
  palette {
    stone = "minecraft:${stone}";
    timber = "minecraft:spruce_log";
    glass = "minecraft:glass_pane";
  }
  floor ground {
    y = 0b; height = 4b;
    room main {
      from = (1b, 1b); size = (${w - 2}b, ${d - 2}b); kind = living;
      floor = stone; wall = stone; frame = timber; ceiling = timber;
      interior { place diffuse { asset = hanging; } }
    }
    facade main.south {
      window { at = center; width = 1b; height = 1b; y_offset = 1b; glass = glass; sill = stone; }
    }
  }
}
`;

export const STRUCTURES = [
  { name: 'tavern', source: structureSource('tavern', 9, 7, 'stone_bricks') },
  {
    name: 'blacksmith',
    source: structureSource('blacksmith', 7, 6, 'deepslate_bricks'),
  },
];

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
export const WORLD_ENTRY = 'assets/worlds/parallel_vale.ashfox';
export const OAK_PATH = 'assets/structures/trees/english_oak.ashfox';
export const OAK_SOURCE = treeSource('english_oak');
const BRIDGE_KITS = new Map(
  ['bridge_arch', 'bridge_timber'].map((name) => {
    const rel = `assets/structures/civil/${name}.ashfox`;
    return [rel, kitSource(name)];
  }),
);

/** Workspace reads for the world entry: stub structures, an oak fixture and std libraries. */
export const readWorldSource = (file: string): string | undefined => {
  const model = livestockFiles.find((entry) => entry.path === file);
  if (model) return model.source;
  if (file === OAK_PATH) return OAK_SOURCE;
  const kit = BRIDGE_KITS.get(file);
  if (kit !== undefined) return kit;
  const stub = STRUCTURES.find(({ name }) => file === `assets/structures/${name}.ashfox`);
  if (stub) return stub.source;
  if (!file.startsWith('library/std/')) return undefined;
  return fs.readFileSync(path.join(REPO_ROOT, 'packages', file), 'utf8');
};

export const MULTI_CHUNK_WORLD = `ashfox 1
world parallel_vale {
${livestockImports}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/civil/bridge_arch.ashfox" as bridge_arch;
  import "../structures/civil/bridge_timber.ashfox" as bridge_timber;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -18;
    seed = 42;
    erosion { hydraulic = 0.4; thermal = 0.25; }
    hydrology { rivers = 3; lakes = true; }
  }
  look {
    preset = golden_hour;
    clouds { altitude = 84; coverage = 0.38; }
    valley_mist { altitude = 10; density = 0.25; }
  }
  region core {
    landform = basin;
    at = (0, 0);
    radius = 112;
    elevation = 64;
    climate = temperate;
    blend = 18;
  }
  settlement haven {
    at = (-48, 36);
    radius = 18;
    safe_zone = 22;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      tavern as inn { offset = (0.5, 0, 0.5); facing = south; }
    }
  }
  settlement ridge_keep {
    at = (46, -34);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      blacksmith as forge { offset = (0, 0, 0.5); facing = west; }
    }
  }
  road king_way {
    from = haven;
    through = [(-8, 12), (18, -10)];
    to = ridge_keep;
    width = 5;
    max_slope = 0.8;
    surface = cobble;
  }
  bridge stone_span {
    on = king_way;
    at = (-8, 12);
    span = 12;
    width = 5;
    style = arch;
  }
  cave deep_hollow {
    entrance = (20, 28);
    path = [(30, 36), (40, 44)];
    radius = 3.2;
    profile = karst_cavern;
  }
  poi lamp {
    asset = wall_lantern;
    at = (-31.5, 28.5);
    facing = east;
  }
  scatter oaks {
    asset = english_oak;
    biome = [temperate_forest, temperate_grass];
    density = 0.06;
    min_spacing = 9;
    avoid = [settlements, roads, water, cliffs];
  }
}`;

export const SMALL_WORLD = `ashfox 1
world tiny_isle {
  terrain { size = 64u; chunk_size = 64u; seed = 9; }
  region isle { landform = island; at = (0, 0); radius = 28; elevation = 24; climate = temperate; }
}`;

export const assertBundlesBitIdentical = (
  expected: WorldGltfBundle,
  actual: WorldGltfBundle,
  label: string,
): void => {
  assert.equal(actual.chunks.length, expected.chunks.length, `${label}: chunk count`);
  assert.equal(
    sha256(actual.manifestJson),
    sha256(expected.manifestJson),
    `${label}: manifest sha256`,
  );
  assert.equal(
    sha256(actual.horizonGlbBytes),
    sha256(expected.horizonGlbBytes),
    `${label}: horizon sha256`,
  );
  assert.equal(
    actual.canopyGlbBytes ? sha256(actual.canopyGlbBytes) : '',
    expected.canopyGlbBytes ? sha256(expected.canopyGlbBytes) : '',
    `${label}: canopy sha256`,
  );
  assert.deepEqual(
    actual.textures.map((t) => [t.path, sha256(t.bytes)]),
    expected.textures.map((t) => [t.path, sha256(t.bytes)]),
    `${label}: shared terrain textures`,
  );
  for (let i = 0; i < expected.chunks.length; i += 1) {
    const a = expected.chunks[i]!;
    const b = actual.chunks[i]!;
    assert.equal(b.cx, a.cx, `${label}: chunk[${i}] cx`);
    assert.equal(b.cz, a.cz, `${label}: chunk[${i}] cz`);
    assert.equal(sha256(b.glbBytes), sha256(a.glbBytes), `${label}: ${a.glbPath} sha256`);
    assert.equal(
      sha256(b.heightBinBytes),
      sha256(a.heightBinBytes),
      `${label}: ${a.heightBinPath} sha256`,
    );
    assert.equal(sha256(b.navBinBytes), sha256(a.navBinBytes), `${label}: ${a.navBinPath} sha256`);
    assert.deepEqual(b.subBinBytes, a.subBinBytes, `${label}: ${a.subBinPath} bytes`);
    assert.equal(sha256(b.metaJson), sha256(a.metaJson), `${label}: ${a.metaPath} sha256`);
  }
};

const worldConfiguration = (name: string, props: ReturnType<typeof testPropWorkspace>) =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name,
    packages: [
      ...props.packages,
      {
        name: 'worlds',
        root: 'assets/worlds',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name, path: `${name}.ashfox` }],
          modules: [],
          dependencies: [],
        },
      },
      {
        name: 'structures',
        root: 'assets/structures',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [
            ...STRUCTURES.map((s) => ({
              name: s.name,
              path: `${s.name}.ashfox`,
            })),
            { name: 'english_oak', path: 'trees/english_oak.ashfox' },
          ],
          modules: [...BRIDGE_KITS.keys()].map((p) => {
            const rel = p.replace(/^assets\/structures\//, '');
            return { subpath: `./${rel.replace(/\.ashfox$/, '')}`, path: rel };
          }),
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [
      {
        name,
        entry: { packageName: 'worlds', entryName: name },
        format: 'glb',
        directory: `dist/${name}`,
      },
    ],
  });

export const makeWorldSnapshot = (
  name: string,
  source: string,
  extraModels: readonly string[],
): Snapshot => {
  const props = testPropWorkspace(extraModels);
  const configuration = worldConfiguration(name, props);
  return {
    input: '.ashfoxworkspace',
    root: os.tmpdir(),
    configuration,
    config: JSON.parse(configuration) as Snapshot['config'],
    files: resolveStdLibraryFiles([
      ...props.files,
      { path: `assets/worlds/${name}.ashfox`, source },
      ...STRUCTURES.map((s) => ({
        path: `assets/structures/${s.name}.ashfox`,
        source: s.source,
      })),

      { path: OAK_PATH, source: OAK_SOURCE },
      ...[...BRIDGE_KITS.entries()].map(([p, s]) => ({ path: p, source: s })),
    ]),
    hash: '',
  };
};

export const withOffsetVoxels = (product: ReturnType<typeof compileWorld>): typeof product => ({
  ...product,
  structures: Object.fromEntries(
    Object.entries(product.structures ?? {}).map(([key, ref]) => {
      assert.ok(ref.grid);
      const voxels = new Int32Array(ref.grid.voxels.length + 3).subarray(3);
      voxels.set(ref.grid.voxels);
      return [key, { ...ref, grid: { ...ref.grid, voxels: publishReadonly(voxels) } }];
    }),
  ),
});
