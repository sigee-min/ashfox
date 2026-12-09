import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileWorldBundleParallel, compileNodeBundle, type Snapshot } from '@ashfox/asset-build';
import {
  compileStructureUnits,
  compileWorld,
  parseStructureSource,
  parseWorldSource,
  type WorldGltfBundle,
} from '@ashfox/engine-core';
import {
  packWorldBuffer,
  unpackWorldFromBuffer,
} from '../../../../packages/asset-build/src/node/worldShared';
import { resolveWorldStructures } from '../../../../packages/engine-core/src/compiler/directory/world';

// Subject: the parallel asset-build pool. CLI test workers default to ASHFOX_JOBS=1, so
// this file sets the parallel job count explicitly.
const PARALLEL_JOBS = String(os.availableParallelism());
process.env.ASHFOX_JOBS = PARALLEL_JOBS;

const sha256 = (data: Uint8Array | string): string =>
  crypto
    .createHash('sha256')
    .update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    .digest('hex');

const structureSource = (id: string, w: number, d: number, stone: string): string =>
  `ashfox 1
structure ${id} {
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
      interior { pendant diffuse { on = center; drop = 0.75; } }
    }
    facade main.south {
      window { at = center; width = 1b; height = 1b; y_offset = 1b; glass = glass; sill = stone; }
    }
  }
}
`;

const STRUCTURES = [
  { name: 'tavern', source: structureSource('tavern', 9, 7, 'stone_bricks') },
  {
    name: 'blacksmith',
    source: structureSource('blacksmith', 7, 6, 'deepslate_bricks'),
  },
];

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const WORLD_ENTRY = 'assets/worlds/parallel_vale.ashfox';
const OAK_PATH = 'assets/structures/trees/english_oak.ashfox';
const OAK_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'showcase', OAK_PATH), 'utf8');

/** Workspace reads for the world entry: stub structures, the showcase oak and std libraries. */
const readWorldSource = (file: string): string | undefined => {
  if (file === OAK_PATH) return OAK_SOURCE;
  const stub = STRUCTURES.find(({ name }) => file === `assets/structures/${name}.ashfox`);
  if (stub) return stub.source;
  return file.startsWith('library/std/')
    ? fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
    : undefined;
};

const structuresForWorld = () =>
  new Map(
    STRUCTURES.map(({ name, source }) => {
      const path = `${name}.ashfox`;
      const parsed = parseStructureSource(source, path);
      const { grid } = compileStructureUnits(
        path,
        new Map([[path, parsed]]),
        {},
        (_, spec) => spec,
      );
      return [name, { id: name, size: grid.size, grid }];
    }),
  );

const MULTI_CHUNK_WORLD = `ashfox 1
world parallel_vale {
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/trees/english_oak.ashfox" as english_oak;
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
  atmosphere {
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
      tavern as inn { offset = (0, 0, 0); facing = south; }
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
      blacksmith as forge { offset = (0, 0, 0); facing = west; }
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
    at = (-32, 28);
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

const SMALL_WORLD = `ashfox 1
world tiny_isle {
  terrain { size = 64u; chunk_size = 64u; seed = 9; }
  region isle { landform = island; at = (0, 0); radius = 28; elevation = 24; climate = temperate; }
}`;

const assertBundlesBitIdentical = (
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

const makeWorldSnapshot = (name: string, source: string): Snapshot => {
  const configuration = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name,
    packages: [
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
          modules: [],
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
  return {
    input: '.ashfoxworkspace',
    root: os.tmpdir(),
    configuration,
    config: JSON.parse(configuration) as Snapshot['config'],
    files: [
      { path: `assets/worlds/${name}.ashfox`, source },
      ...STRUCTURES.map((s) => ({
        path: `assets/structures/${s.name}.ashfox`,
        source: s.source,
      })),
      { path: OAK_PATH, source: OAK_SOURCE },
    ],
    hash: '',
  };
};

const withOffsetVoxels = (product: ReturnType<typeof compileWorld>): typeof product => ({
  ...product,
  structures: Object.fromEntries(
    Object.entries(product.structures ?? {}).map(([key, ref]) => {
      assert.ok(ref.grid);
      const voxels = new Int32Array(ref.grid.voxels.length + 3).subarray(3);
      voxels.set(ref.grid.voxels);
      return [key, { ...ref, grid: { ...ref.grid, voxels } }];
    }),
  ),
});

const runTests = async (): Promise<void> => {
  const unit = parseWorldSource(MULTI_CHUNK_WORLD, 'parallel_vale.ashfox');
  const product = compileWorld(unit, {
    structures: structuresForWorld(),
    trees: resolveWorldStructures(unit, WORLD_ENTRY, readWorldSource).trees,
    file: 'parallel_vale.ashfox',
  });
  assert.ok(product.trees?.english_oak, 'imported oak species reaches the product');
  assert.equal(product.heightfield.chunksPerAxis, 4);

  // A deliberate mask override distinguishes transport from recomputation.
  const mask = product.landUse;
  const cells = new Uint8Array(mask.cells.length + 7).subarray(7);
  cells.fill(5);
  const sealed = withOffsetVoxels({ ...product, landUse: { ...mask, cells } });
  for (const shared of [true, false]) {
    const { buffer, layout } = packWorldBuffer(sealed, shared);
    const received =
      buffer instanceof ArrayBuffer
        ? structuredClone(buffer, { transfer: [buffer] })
        : structuredClone(buffer);
    const restored = unpackWorldFromBuffer(`land-use-roundtrip-${shared}`, received, layout);
    assert.deepEqual(restored.landUse, sealed.landUse);
    assert.deepEqual(restored.boulevards, sealed.boulevards);
    assert.equal(restored.landUse.cells.buffer, received, 'mask is a view over the packed bytes');
    const structures = Object.entries(restored.structures ?? {});
    assert.equal(structures.length, 2);
    for (const [key, { grid }] of structures) {
      assert.ok(grid);
      assert.deepEqual(grid, sealed.structures?.[key]?.grid);
      assert.equal(grid.voxels.buffer, received, 'voxels are a view over the packed bytes');
      assert.equal(grid.voxels.byteOffset % Int32Array.BYTES_PER_ELEMENT, 0);
    }
  }

  const normalBundle = await compileWorldBundleParallel(product, {
    singleThreaded: true,
  });
  const singleBundle = await compileWorldBundleParallel(sealed, {
    singleThreaded: true,
  });
  assert.ok(
    normalBundle.chunks.some(
      (chunk, i) => sha256(chunk.glbBytes) !== sha256(singleBundle.chunks[i]!.glbBytes),
    ),
    'flora must observe the supplied mask',
  );
  const sabBundle = await compileWorldBundleParallel(sealed, {
    useSharedArrayBuffer: true,
    maxWorkers: 2,
  });
  const transferBundle = await compileWorldBundleParallel(sealed, {
    useSharedArrayBuffer: false,
    maxWorkers: 2,
  });

  assert.ok(product.worldState.interiorLights?.length);
  const chunkJson = (bytes: Uint8Array): string => {
    const header = Buffer.from(bytes);
    return header.toString('utf8', 20, 20 + header.readUInt32LE(12));
  };
  assert.ok(
    singleBundle.chunks.some((chunk) => chunkJson(chunk.glbBytes).includes('ashfoxTrimCount')),
  );
  assert.ok(
    singleBundle.chunks.some((chunk) => chunkJson(chunk.glbBytes).includes('world_window_glass')),
  );
  assert.ok(
    singleBundle.chunks.some((chunk) => chunkJson(chunk.glbBytes).includes('world_window_distant')),
  );
  assertBundlesBitIdentical(singleBundle, sabBundle, 'SharedArrayBuffer');
  assertBundlesBitIdentical(singleBundle, transferBundle, 'Transferable fallback');

  const smallProduct = compileWorld(parseWorldSource(SMALL_WORLD, 'tiny_isle.ashfox'), {
    structures: new Map(),
    file: 'tiny_isle.ashfox',
  });
  const smallSingle = await compileWorldBundleParallel(smallProduct, {
    singleThreaded: true,
  });
  const smallAuto = await compileWorldBundleParallel(smallProduct, {
    useSharedArrayBuffer: true,
  });
  assertBundlesBitIdentical(smallSingle, smallAuto, '1-chunk fallback');

  const snapshot = makeWorldSnapshot('parallel_vale', MULTI_CHUNK_WORLD);
  const prevJobs = process.env.ASHFOX_JOBS;
  try {
    process.env.ASHFOX_JOBS = '1';
    const seqNode = await compileNodeBundle(snapshot, 'parity-test', undefined, { noCache: true });
    process.env.ASHFOX_JOBS = PARALLEL_JOBS;
    const parNode = await compileNodeBundle(snapshot, 'parity-test', undefined, { noCache: true });
    assert.equal(parNode.bundleHash, seqNode.bundleHash, 'node bundleHash parity');
    assert.equal(parNode.artifacts.length, seqNode.artifacts.length, 'node artifact count');
    for (let i = 0; i < seqNode.artifacts.length; i += 1) {
      const sa = seqNode.artifacts[i]!;
      const pa = parNode.artifacts[i]!;
      assert.equal(pa.path, sa.path);
      assert.equal(sha256(pa.bytes), sha256(sa.bytes), `node artifact ${sa.path} sha256`);
    }
  } finally {
    if (prevJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = prevJobs;
  }
};

runTests()
  .then(() => {
    console.log('worldparallel parity tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
