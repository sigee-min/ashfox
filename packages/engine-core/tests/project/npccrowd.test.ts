import * as THREE from 'three';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { SourceFailureError } from '../../src/project/source/failure';
import { WorldInputError } from '../../src/project/world';
import { npcSidecarLoader } from '../support/npckit';
import {
  loadWorldNpcKit,
  createWorldLifeController,
} from '../../../library/sdk/three/adapters/v185';
import { worldModelBindings } from '../../../../packages/library/sdk/spec/lifeModels';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readStandalone } from '../../../asset-build/src/node/standalone';
import { compileNodeBundle } from '../../../asset-build/src/node/compile';
import { resolveWorkerCount } from '../../../asset-build/src/node/workerPool';
import {
  compileWorldSettlementStructures,
  compileWorldLifeModels,
  createWorldNpcCompiler,
} from '../../../asset-build/src/node/worldImports';
import {
  loadBundledStdLibrary,
  resolveStdLibraryFiles,
} from '../../../asset-build/src/node/stdlib';
import { bakeModelCrowdBat, openAssetProject, sliceWorkspace } from '../../src';
import { resolveWorldModelImports } from '../../src/compiler/directory/worldResidents';
import { prepareDirectoryWorld } from '../support/directoryworld';
import { collectEntryClosure } from '../../src/project/directory/closure';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { inspectNativeSource } from '../../src/project/directory/source';
import {
  HAMLET_MODEL_PATH,
  HAMLET_WORKSPACE,
  HAMLET_WORLD_PATH,
  hamletFiles,
} from '../support/hamlet';
import { testPropWorkspace } from '../support/propbundle';
import { compileDirectoryWorkspace } from '../support/camera';
import { hamletActor } from '../support/hamlet';

// Fixture townsfolk archetypes bake deterministic 15 fps crowd BATs with the canonical
// idle/walk/sit/work clip set the world NPC renderer drives.

const NPC_ARCHETYPES = [
  'npc_villager',
  'npc_farmer',
  'npc_smith',
  'npc_merchant',
  'npc_guard',
  'npc_commuter_suit',
  'npc_commuter_casual',
  'npc_commuter_coat',
] as const;
const CANONICAL_CLIPS = ['idle', 'walk', 'sit', 'work'] as const;
const MAX_BAT_BYTES = 48 * 1024;

for (const name of NPC_ARCHETYPES) {
  const crowd = hamletActor(name);
  const compiled = compileDirectoryWorkspace(crowd.cfg, crowd.files, loadBundledStdLibrary());
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product: (typeof compiled.products)[number] | undefined = compiled.products.find(
    (p) => p.entry.entryName === name,
  );
  assert.ok(product, `missing fixture product ${name}`);
  assert.equal(product.kind, 'model');
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: {
      id: name,
      revision: '1',
      createdAt: '2000-01-01T00:00:00.000Z',
    },
  });
  assert.equal(opened.ok, true, `${name} opens`);
  if (!opened.ok) continue;
  const baked = bakeModelCrowdBat(opened.project.document);
  assert.ok(baked, `${name} declares crowd = true`);
  const { metadata } = baked;
  assert.equal(metadata.fps, 15, `${name} crowd_fps`);
  for (const clip of CANONICAL_CLIPS) {
    const meta = metadata.clips[clip];
    assert.ok(meta, `${name} bakes ${clip}`);
    assert.equal(meta.loop, 'loop', `${name} ${clip} loops`);
    assert.ok(meta.frameCount >= 2, `${name} ${clip} has frames`);
  }
  assert.ok(
    baked.binary.byteLength <= MAX_BAT_BYTES,
    `${name} BAT ${baked.binary.byteLength} B exceeds ${MAX_BAT_BYTES} B`,
  );
  const again = bakeModelCrowdBat(opened.project.document)!;
  assert.deepEqual(
    Buffer.from(again.binary),
    Buffer.from(baked.binary),
    `${name} bake determinism`,
  );
}

// A non-showcase world renders residents with the archetype models it imports, resolved
// through its own workspace packages and the bundled std library alone.

const withStd = (files: readonly DirectoryFile[]): ReadonlyMap<string, DirectoryFile> => {
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const [spec, source] of loadBundledStdLibrary()) {
    byPath.set(`library/${spec}.ashfox`, { path: `library/${spec}.ashfox`, source });
  }
  return byPath;
};

const compileHamlet = (files: readonly DirectoryFile[]) =>
  prepareDirectoryWorld(withStd(files), HAMLET_WORLD_PATH, HAMLET_WORKSPACE.packages).world;

const hamletSidecars = (files: readonly DirectoryFile[]) =>
  compileWorldLifeModels(compileHamlet(files), {
    sourcePath: HAMLET_WORLD_PATH,
    files,
    workspace: HAMLET_WORKSPACE,
  });

const themePath = 'library/std/world/theme/settlements.ashfox';

const flockHamlet = (model: string | undefined) => {
  const files = hamletFiles().map(({ path, source }) => ({
    path,
    source: path === HAMLET_WORLD_PATH ? source.replace(/^.*flock_bird.*$/m, '') : source,
  }));
  const map = new Map(withStd(files));
  map.set(themePath, {
    path: themePath,
    source: map
      .get(themePath)!
      .source.replace('flock = flock_bird;', model === undefined ? '' : 'flock = ' + model + ';'),
  });
  return prepareDirectoryWorld(map, HAMLET_WORLD_PATH, HAMLET_WORKSPACE.packages).world;
};

const testFlockBindings = async () => {
  assert.deepEqual(flockHamlet(undefined).worldState.life!.flocks, []);
  assert.throws(
    () => flockHamlet('"../bad"'),
    (error) => {
      assert.ok(error instanceof SourceFailureError);
      assert.equal(error.diagnostics[0]!.location?.file, themePath);
      assert.match(error.message, /Invalid flock model/);
      return true;
    },
  );
  assert.throws(
    () => flockHamlet('tern'),
    (error) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.file, HAMLET_WORLD_PATH);
      assert.match(error.message, /missing tern/);
      const source = hamletFiles().find((f) => f.path === HAMLET_WORLD_PATH)!.source;
      assert.match(source.split('\n')[error.detail.span!.start.line - 1]!, /settlement hamlet/);
      return true;
    },
  );
  assert.throws(
    () => flockHamlet('chicken'),
    (error) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.file, HAMLET_WORLD_PATH);
      assert.match(error.message, /Conflicting life model chicken/);
      return true;
    },
  );

  const files = hamletFiles().map(({ path, source }) => {
    if (path !== HAMLET_WORLD_PATH) return { path, source };
    const second = source
      .slice(source.indexOf('  settlement hamlet'), source.lastIndexOf('}'))
      .replace('settlement hamlet {', 'settlement harbor { theme = TownTheme;')
      .replace('at = (0, 0)', 'at = (32, 0)');
    return {
      path,
      source:
        source
          .slice(0, source.lastIndexOf('}'))
          .replace(
            'world hamlet {',
            'world hamlet { import "../models/livestock/tern.ashfox" as tern;',
          )
          .replace(
            'settlement hamlet {\n    at = (0, 0)',
            'settlement hamlet {\n    at = (-32, 0)',
          ) +
        second +
        '}',
    };
  });
  const bird = files.find((f) => f.path.endsWith('/flock_bird.ashfox'))!;
  files.push({
    path: bird.path.replace('flock_bird', 'tern'),
    source: bird.source.replaceAll('flock_bird', 'tern'),
  });
  const map = new Map(withStd(files));
  map.set(themePath, {
    path: themePath,
    source: map
      .get(themePath)!
      .source.replace('flock = flock_bird;', 'flock = tern;')
      .replaceAll(', LargeHerd, SmallHerd', ''),
  });
  const world = prepareDirectoryWorld(map, HAMLET_WORLD_PATH, HAMLET_WORKSPACE.packages).world;
  const doc = JSON.parse(buildWorldManifestJson(world, [], false, []));
  readWorldManifest(doc);
  const life = doc.worldState.life as NonNullable<typeof world.worldState.life>;
  assert.doesNotMatch(JSON.stringify(world.settlements), /"flock":/);
  assert.doesNotMatch(JSON.stringify(doc.settlements), /"flock":/);
  assert.deepEqual(life.flocks, world.worldState.life!.flocks);
  assert.deepEqual(
    life.flocks.map((f) => [f.settlement, f.model]),
    [
      ['hamlet', 'tern'],
      ['harbor', 'flock_bird'],
    ],
  );
  const sidecars = await compileWorldLifeModels(world, {
    files,
    sourcePath: HAMLET_WORLD_PATH,
    workspace: HAMLET_WORKSPACE,
  });
  const bytes = new Map(sidecars.map((f) => [f.path, f.bytes]));
  for (const model of ['tern', 'flock_bird']) {
    const base = 'npcs/' + model;
    assert.equal(Buffer.from(bytes.get(base + '.glb')!).toString('utf8', 0, 4), 'glTF');
    const meta = JSON.parse(Buffer.from(bytes.get(base + '.bat.json')!).toString());
    assert.equal(bytes.get(base + '.bat.bin')!.length, meta.width * meta.height * 8);
    assert.deepEqual(Object.keys(meta.clips).sort(), ['flap', 'glide']);
  }
  const kit = await loadWorldNpcKit(worldModelBindings(life), npcSidecarLoader(bytes));
  const root = new THREE.Group();
  const controller = createWorldLifeController(root, life, { npcs: kit });
  controller.update(0.5, 'noon');
  const birds: THREE.InstancedMesh[] = [];
  root.traverseVisible((o) => {
    if (o instanceof THREE.InstancedMesh && o.name === 'ashfoxWorldBirds') birds.push(o);
  });
  assert.equal(birds.length, 2);
  for (const [i, mesh] of birds.entries()) {
    const flock = life.flocks.find((f) => f.model === ['flock_bird', 'tern'][i])!;
    assert.equal(mesh.count, flock.count);
    const pose = new THREE.Matrix4();
    mesh.getMatrixAt(0, pose);
    assert.ok(Math.abs(pose.elements[12]! - flock.center[0]) <= flock.radius);
    assert.ok(Math.abs(pose.getMaxScaleOnAxis() - 0.42) < 1e-6);
  }
  controller.dispose();
};

const testHamletCompilesItsNpcs = async (): Promise<void> => {
  const files = hamletFiles();
  const world = compileHamlet(files);
  assert.deepEqual(world.worldState.life?.residentModels, ['npc_villager']);
  assert.deepEqual(world.worldState.life?.flocks, [
    {
      id: 'flock_hamlet',
      settlement: 'hamlet',
      model: 'flock_bird',
      center: [-5.5, 40, 11.5],
      radius: 10,
      count: 7,
      stages: ['dawn', 'noon', 'golden_hour'],
    },
  ]);
  const sidecars = await hamletSidecars(files);
  assert.deepEqual(
    sidecars.map((f) => f.path),
    [
      'npcs/chicken.glb',
      'npcs/chicken.bat.bin',
      'npcs/chicken.bat.json',
      'npcs/flock_bird.glb',
      'npcs/flock_bird.bat.bin',
      'npcs/flock_bird.bat.json',
      'npcs/npc_villager.glb',
      'npcs/npc_villager.bat.bin',
      'npcs/npc_villager.bat.json',
    ],
  );
  assert.equal(Buffer.from(sidecars[0]!.bytes).toString('utf8', 0, 4), 'glTF');
  const meta = JSON.parse(Buffer.from(sidecars[8]!.bytes).toString('utf8'));
  assert.deepEqual(Object.keys(meta.clips).sort(), ['idle', 'sit', 'walk', 'work']);
};

const testHamletWithoutArchetypeFailsClosed = async (): Promise<void> => {
  assert.throws(
    () => compileHamlet(hamletFiles(false)),
    /life models for world "hamlet".*missing npc_villager/,
  );
  const world = compileHamlet(hamletFiles());
  const unimported = {
    ...world,
    source: {
      ...world.source,
      entryImports: world.source.entryImports.filter((imp) => imp.kind !== 'model'),
    },
  };
  await assert.rejects(
    compileWorldLifeModels(unimported, {
      sourcePath: HAMLET_WORLD_PATH,
      files: hamletFiles(),
      workspace: HAMLET_WORKSPACE,
    }),
    /World "hamlet" settlements need life models "chicken", "flock_bird", "npc_villager" but no model import provides it/,
  );
};

/** Editing an imported archetype model reaches the world's cache key and its npcs/ sidecars. */
const testHamletNpcEditsInvalidate = async (): Promise<void> => {
  const files = hamletFiles();
  const metaByPath = new Map(files.map((f) => [f.path, inspectNativeSource(f.source, f.path)]));
  for (const [path, file] of withStd([])) {
    metaByPath.set(path, inspectNativeSource(file.source, path));
  }
  const closure = collectEntryClosure(HAMLET_WORLD_PATH, HAMLET_WORKSPACE.packages, metaByPath);
  assert.ok(closure.ok, JSON.stringify(closure));
  assert.ok(
    closure.paths.includes(HAMLET_MODEL_PATH),
    'the world closure hashes its archetype model',
  );
  assert.ok(
    closure.paths.includes('assets/module/kit/motion.ashfox'),
    'and the packages it imports',
  );
  const before = await hamletSidecars(files);
  const after = await hamletSidecars(hamletFiles(true, '#8a5d3f, #b4835e, #d6a982'));
  assert.notEqual(
    Buffer.compare(Buffer.from(before[6]!.bytes), Buffer.from(after[6]!.bytes)),
    0,
    'a repainted archetype rebuilds its sidecars',
  );
};

/** Dot segments resolve before classifying an import, never after it. */
const testResolvedModelBucket = (): void => {
  const files = hamletFiles();
  for (const spelling of [
    './../models/./npc/npc_villager.ashfox',
    '../models/npc/../npc/npc_villager.ashfox',
  ]) {
    const changed = files.map((f) =>
      f.path === HAMLET_WORLD_PATH
        ? { ...f, source: f.source.replace('../models/npc/npc_villager.ashfox', spelling) }
        : f,
    );
    assert.deepEqual(compileHamlet(changed).worldState.life?.residentModels, ['npc_villager']);
  }
  const misplaced = files.map((f) =>
    f.path === HAMLET_WORLD_PATH
      ? {
          ...f,
          source: f.source.replace(
            '../models/npc/npc_villager.ashfox',
            '../models/../other/npc_villager.ashfox',
          ),
        }
      : f.path === HAMLET_MODEL_PATH
        ? { ...f, path: 'assets/other/npc_villager.ashfox' }
        : f,
  );
  assert.throws(() => compileHamlet(misplaced), /structure import consumed/);
  const { source } = compileHamlet(files);
  assert.throws(
    () =>
      resolveWorldModelImports(
        {
          ...source,
          entryImports: source.entryImports.map((i) =>
            i.kind === 'model' ? { ...i, path: '../models/../other/npc_villager.ashfox' } : i,
          ),
        },
        HAMLET_WORLD_PATH,
        (p) => misplaced.find((f) => f.path === p)?.source,
      ),
    /model source under assets\/models\//,
  );
};

const prepareParallelWorldBuild = () => {
  const props = testPropWorkspace();
  const propModels = props.packages.find((pkg) => pkg.name === 'models');
  assert.ok(propModels);
  const files = [
    ...hamletFiles().filter((f) => !props.files.some((p) => p.path === f.path)),
    ...props.files,
  ];
  const secondPath = 'assets/worlds/hamlet_two.ashfox';
  const world = files.find((f) => f.path === HAMLET_WORLD_PATH)!;
  const second = {
    path: secondPath,
    source: world.source
      .replace('world hamlet {', 'world hamlet_two {')
      .replace('../models/npc/', './../models/./npc/'),
  };
  const names = ['hamlet', 'hamlet_two'];
  const packages = HAMLET_WORKSPACE.packages.map((pkg) => {
    if (pkg.name === 'worlds') {
      return {
        ...pkg,
        manifest: {
          ...pkg.manifest,
          entries: names.map((name) => ({ name, path: `${name}.ashfox` })),
        },
      };
    }
    if (pkg.name === propModels.name) {
      return {
        ...pkg,
        manifest: {
          ...pkg.manifest,
          modules: [...pkg.manifest.modules, ...propModels.manifest.modules],
        },
      };
    }
    return pkg;
  });
  // The prop sources stay as modules so the two world jobs occupy distinct workers.
  const sliced = sliceWorkspace({
    config: HAMLET_WORKSPACE,
    packagesOverride: packages,
    keepEntryPaths: new Set([HAMLET_WORLD_PATH, secondPath]),
    keepModulePaths: new Set(files.map((f) => f.path)),
    includeUndeclaredDeps: true,
    dropEmptyPackages: true,
    exports: names.map((name) => ({
      name,
      entry: { packageName: 'worlds', entryName: name },
      format: 'glb',
      directory: `dist/${name}`,
    })),
  });
  assert.equal(sliced.packages.flatMap((p) => p.manifest.entries).length, 2);
  return { configuration: sliced.configJson, files: [...files, second], names };
};

/** Two cold world entries in the actual worker pool share the coordinator-owned sidecar bytes. */
const testParallelWorldBuild = async (): Promise<void> => {
  const { configuration, files, names } = prepareParallelWorldBuild();
  const previous = process.env.ASHFOX_JOBS;
  process.env.ASHFOX_JOBS = '2';
  try {
    assert.equal(resolveWorkerCount(2), 2, 'the test requires two workers');
    const bundle = await compileNodeBundle(
      {
        input: '.ashfoxworkspace',
        root: '',
        configuration,
        config: readDirectoryWorkspace(configuration),
        files: resolveStdLibraryFiles(files),
        hash: '',
      },
      'npc-pool-test',
      undefined,
      { noCache: true },
    );
    for (const suffix of ['glb', 'bat.bin', 'bat.json']) {
      const shared = names.map(
        (name) =>
          bundle.artifacts.find((f) => f.path === `assets/${name}/npcs/npc_villager.${suffix}`)
            ?.bytes,
      );
      assert.ok(shared[0]?.length);
      assert.equal(shared[0], shared[1], `one compiled ${suffix} shared across world workers`);
    }
  } finally {
    if (previous === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = previous;
  }
};

const testConcurrentNpcCompiler = async (): Promise<void> => {
  const files = hamletFiles();
  const world = compileHamlet(files);
  const compile = createWorldNpcCompiler();
  const sources = { sourcePath: HAMLET_WORLD_PATH, files, workspace: HAMLET_WORKSPACE };
  await assert.rejects(
    createWorldNpcCompiler(AbortSignal.abort())(
      world,
      worldModelBindings({ residentModels: ['npc_villager'] }),
      sources,
    ),
    /Compilation cancelled/,
  );
  const [a, b] = await Promise.all([
    compile(world, worldModelBindings({ residentModels: ['npc_villager'] }), sources),
    compile(world, worldModelBindings({ residentModels: ['npc_villager'] }), sources),
  ]);
  assert.ok(a.length > 0 && a.every((f, i) => f.bytes === b[i]?.bytes));
  const edited = hamletFiles(true, '#8a5d3f, #b4835e, #d6a982');
  const different = await compile(
    compileHamlet(edited),
    worldModelBindings({ residentModels: ['npc_villager'] }),
    {
      ...sources,
      files: edited,
    },
  );
  assert.notEqual(
    Buffer.compare(Buffer.from(a[0]!.bytes), Buffer.from(different[0]!.bytes)),
    0,
    'a changed effective closure is not a cache hit',
  );
};

/** A standalone file keeps its canonical workspace bucket without relocating output ownership. */
const testStandaloneModelBucket = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'npc-standalone-'));
  try {
    for (const file of hamletFiles()) {
      const logical =
        file.path === 'assets/module/kit/motion.ashfox'
          ? 'assets/models/npc/motion.ashfox'
          : file.path.replace('assets/module/markers/', 'assets/models/livestock/');
      const absolute = path.join(root, logical);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(
        absolute,
        file.source
          .replace('"kit/motion"', '"./motion.ashfox"')
          .replace(/"markers\/(marker|finish)"/g, '"./$1.ashfox"'),
      );
    }
    const snapshot = readStandalone(path.join(root, HAMLET_WORLD_PATH), (file) =>
      fs.readFileSync(file, 'utf8'),
    );
    assert.equal(snapshot.root, path.join(root, 'assets'));
    assert.equal(snapshot.outputSource, 'worlds/hamlet.ashfox');
    assert.ok(snapshot.files.some((f) => f.path === HAMLET_MODEL_PATH));
    const world = prepareDirectoryWorld(
      withStd(snapshot.files),
      HAMLET_WORLD_PATH,
      snapshot.config.packages,
    ).world;
    const artifacts = await compileWorldLifeModels(world, {
      sourcePath: HAMLET_WORLD_PATH,
      workspace: snapshot.config,
      files: snapshot.files,
    });
    assert.equal(artifacts.length, 9);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const testStandardSidecars = async () => {
  const files = hamletFiles().map(({ path, source }) => {
    if (path === HAMLET_WORLD_PATH)
      return {
        path,
        source: source
          .replace('../structures/cottage.ashfox', 'std/asset/cottage')
          .replace('../models/npc/npc_villager.ashfox', 'std/asset/npc_villager'),
      };
    if (path === HAMLET_MODEL_PATH)
      return {
        path: 'library/std/asset/npc_villager.ashfox',
        source: source.replace('kit/motion', 'std/asset/motion'),
      };
    if (path === 'assets/module/kit/motion.ashfox')
      return { path: 'library/std/asset/motion.ashfox', source };
    if (path === 'assets/structures/cottage.ashfox')
      return {
        path: 'library/std/asset/cottage.ashfox',
        source: source
          .replace(
            'structure cottage {',
            'structure cottage { import "std/asset/notice_board" as board;',
          )
          .replace('palette {', 'palette { sign = asset(board, oak_planks);')
          .replace('  box {', '  set { at = (2b, 1b, 2b); block = sign; facing = north; } box {'),
      };
    return { path, source };
  });
  const world = compileHamlet(files);
  const sources = { sourcePath: HAMLET_WORLD_PATH, files, workspace: HAMLET_WORKSPACE };
  const buildings = compileWorldSettlementStructures(world, sources);
  assert.ok(buildings.get('cottage')?.length);
  const npcs = await createWorldNpcCompiler()(
    world,
    worldModelBindings({ residentModels: ['npc_villager'] }),
    sources,
  );
  assert.equal(npcs.length, 3);
  assert.ok(npcs.every((f) => f.bytes.length > 0));
};

const pending = (async () => {
  await testFlockBindings();
  await testStandardSidecars();
  await testHamletCompilesItsNpcs();
  await testHamletWithoutArchetypeFailsClosed();
  await testHamletNpcEditsInvalidate();
  testResolvedModelBucket();
  await testConcurrentNpcCompiler();
  await testParallelWorldBuild();
  await testStandaloneModelBucket();
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
