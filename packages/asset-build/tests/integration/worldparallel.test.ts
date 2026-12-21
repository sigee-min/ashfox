import {
  parallelVale,
  SMALL_WORLD,
  readWorldSource,
  WORLD_ENTRY,
} from '../../../../packages/engine-core/tests/support/parallelVale';
import {
  testStructureCatalog,
  testBridgeProfiles,
  testStampKits,
} from '../../../../packages/engine-core/tests/support/look';
import { testSurfaces } from '../../../../packages/engine-core/tests/support/look';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { resolveWorldAmbience } from '../../../../packages/engine-core/src/compiler/world/ambienceDesign';
import { resolveWorldAmbient } from '../../../../packages/engine-core/src/compiler/world/ambientDesign';
import { resolveWorldWaterModule } from '../../../../packages/engine-core/src/compiler/world/waterLook';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileWorldBundleParallel, createWorldNpcCompiler } from '@ashfox/asset-build';
import { compileWorld, parseWorldSource } from '@ashfox/engine-core';
import { evaluateWorldAudit } from '@ashfox/engine-core/exports/world';
import { NPC_CLIPS } from '../../../library/sdk/spec/lifeModels';
import {
  testModelWorkspace,
  testPropModels,
} from '../../../../packages/engine-core/tests/support/propbundle';
import { worldDeliveryStrategy } from '../../src/bundle/delivery/world';
import { hasWorldArtifacts } from '../../src/bundle/delivery/worldArtifacts';
import { workspaceConfig } from './support/workspace';
import {
  packWorldBuffer,
  unpackWorldFromBuffer,
} from '../../../../packages/asset-build/src/node/worldShared';
import { resolveWorldStructures } from '../../../../packages/engine-core/src/compiler/directory/world';
import {
  resolveLook,
  createPresetLookResolver,
} from '../../../../packages/engine-core/src/compiler/look/resolve';
import {
  assertBundlesBitIdentical,
  PARALLEL_JOBS,
  sha256,
  withOffsetVoxels,
} from './support/worldparallel';

// Subject: the parallel asset-build pool. CLI test workers default to ASHFOX_JOBS=1, so
// this file sets the parallel job count explicitly.
process.env.ASHFOX_JOBS = PARALLEL_JOBS;

const compileFixtureWorld = (
  source: string,
  file: string,
  extra: Partial<Parameters<typeof compileWorld>[1]> = {},
) => {
  const unit = parseWorldSource(source, file);
  return compileWorld(unit, {
    look: resolveLook(unit.look, file, readWorldSource).look,
    civilProfiles: testBridgeProfiles,
    stampKits: testStampKits,
    surfaces: testSurfaces,
    cameraResolver: testCameraResolver(),
    ambient: resolveWorldAmbient(file, readWorldSource).ambient,
    water: resolveWorldWaterModule(file, readWorldSource).water,
    ambience: resolveWorldAmbience(file, readWorldSource).ambience,
    structures: new Map(),
    resolvePreset: createPresetLookResolver(file, readWorldSource),
    file,
    ...extra,
  });
};

const runTests = async (): Promise<void> => {
  const unit = parseWorldSource(parallelVale(true), WORLD_ENTRY);
  const resolved = resolveWorldStructures(testStructureCatalog, unit, WORLD_ENTRY, readWorldSource);
  const product = compileFixtureWorld(parallelVale(true), WORLD_ENTRY, {
    structures: resolved.structures,
    trees: resolved.trees,
    models: testPropModels(),
  });
  assert.ok(product.trees?.english_oak, 'imported oak species reaches the product');
  assert.equal(product.heightfield.chunksPerAxis, 2);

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
    const worldKey = `land-use-roundtrip-${shared}`;
    const restored = unpackWorldFromBuffer(worldKey, received, layout);
    assert.deepEqual(restored.landUse, sealed.landUse);
    assert.deepEqual(restored.cameraViews, sealed.cameraViews);
    assert.deepEqual(restored.boulevards, sealed.boulevards);
    assert.equal(restored.landUse.cells.buffer, received, 'mask is a view over the packed bytes');
    const structures = Object.entries(restored.structures ?? {});
    assert.equal(structures.length, Object.keys(sealed.structures ?? {}).length);
    assert.ok(structures.length >= 2);
    for (const [key, { grid }] of structures) {
      assert.ok(grid);
      assert.deepEqual(grid, sealed.structures?.[key]?.grid);
      assert.ok(grid.voxels instanceof Int32Array);
      assert.equal(grid.voxels.buffer, received, 'voxels are a view over the packed bytes');
      assert.equal(grid.voxels.byteOffset % Int32Array.BYTES_PER_ELEMENT, 0);
      const original = grid.voxels[0]!;
      const voxelAlias = new Int32Array(received, grid.voxels.byteOffset, grid.voxels.length);
      voxelAlias[0] = original + 1;
      try {
        assert.throws(() => unpackWorldFromBuffer(worldKey, received, layout), {
          message: `Published cache buffer mutated: ${worldKey}`,
        });
      } finally {
        voxelAlias[0] = original;
      }
      assert.equal(unpackWorldFromBuffer(worldKey, received, layout), restored);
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
  for (const c of singleBundle.chunks) assert.ok(c.glbBytes.byteLength <= 2097152, c.glbPath);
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

  const smallProduct = compileFixtureWorld(SMALL_WORLD, 'tiny_isle.ashfox');
  const smallSingle = await compileWorldBundleParallel(smallProduct, {
    singleThreaded: true,
  });
  const smallAuto = await compileWorldBundleParallel(smallProduct, {
    useSharedArrayBuffer: true,
  });
  assertBundlesBitIdentical(smallSingle, smallAuto, '1-chunk fallback');

  // GI sidecar delivery and manifest validation (independent of sub).
  const gi0 = smallSingle.chunks[0]!;
  const [giPath, giData, id] = [gi0.giBinPath!, gi0.giBinBytes!, smallProduct.id];
  const sub = giPath.replace(/\.gi\.bin$/, '.sub.bin');
  const deliver = async (patch: Partial<typeof gi0>, mode?: 'drop' | 'sub') => {
    const src =
      mode === 'sub' ? { ...gi0, subBinPath: sub, subBinBytes: new Uint8Array([1]) } : gi0;
    const chunk =
      mode === 'drop'
        ? { ...src, giBinPath: undefined, giBinBytes: undefined }
        : { ...src, ...patch };
    const m = JSON.parse(smallSingle.manifestJson) as { chunks: Record<string, unknown>[] };
    if (mode === 'drop') delete m.chunks[0]!.giBinPath;
    else if ('giBinPath' in patch) m.chunks[0]!.giBinPath = patch.giBinPath;
    if (mode === 'sub') m.chunks[0]!.subBinPath = sub;
    const ctx = {
      kind: 'world' as const,
      entry: { packageName: 'w', entryName: id },
      sourcePath: 'tiny_isle.ashfox',
      declarations: { outputs: [], previews: [] },
      config: workspaceConfig('gi', [] as string[]),
      unit: parseWorldSource(SMALL_WORLD, 'tiny_isle.ashfox'),
      world: smallProduct,
      propModelSources: new Map<string, string>(),
      audit: evaluateWorldAudit(smallProduct, smallSingle),
      bundle: { ...smallSingle, chunks: [chunk], manifestJson: JSON.stringify(m) },
    };
    const out = await worldDeliveryStrategy.compileArtifacts({ name: id, format: 'glb' }, ctx, {
      buildKey: 'gi',
    });
    return {
      meta: worldDeliveryStrategy.buildMetadata(ctx),
      m,
      files: new Map(out.files.map((f) => [f.path, f.bytes])),
    };
  };
  const [ok, okSub, none] = await Promise.all([
    deliver({}),
    deliver({}, 'sub'),
    deliver({}, 'drop'),
  ]);
  const [miss, badF] = [new Map(ok.files), new Map(ok.files)];
  miss.delete(giPath);
  ok.m.chunks[0]!.giBinPath = '../x.gi.bin';
  badF.set(`${id}.world.json`, Buffer.from(JSON.stringify(ok.m)));
  const has = (r: typeof ok, f = r.files) => hasWorldArtifacts(r.meta, id, f);
  assert.deepEqual(
    [ok.files.get(giPath), okSub.files.get(giPath), none.files.has(giPath)],
    [giData, giData, false],
  );
  assert.deepEqual(
    [
      has(ok),
      has(okSub),
      has(none),
      has(ok, miss),
      has(none, new Map(none.files).set(giPath, giData)),
    ],
    [true, true, true, false, false],
  );
  for (const b of [
    { giBinBytes: undefined },
    { giBinPath: undefined },
    { giBinPath: '../x.gi.bin' },
  ])
    await assert.rejects(() => deliver(b));
  assert.throws(() => has(ok, badF), /Invalid world GI path/);

  // Required crowd clips and canonical delivery caching via createWorldNpcCompiler.
  const sailorPath = 'assets/models/harbor/port_sailor.ashfox';
  const sailor = fs.readFileSync(
    path.resolve(__dirname, '../../../../docs/showcase', sailorPath),
    'utf8',
  );
  const noWork = sailor
    .replace(/\s*motion work :[\s\S]*?\n  \}\n/, '\n')
    .replace('[idle, walk, sit, work]', '[idle, walk, sit]');
  const extra = sailor
    .replace('motion sit', 'motion wave')
    .replace('[idle, walk, sit, work]', '[idle, walk, sit, work, wave]')
    .replace(
      'motions =',
      sailor.slice(sailor.indexOf('motion sit'), sailor.indexOf('motion work')) + 'motions =',
    );
  const ws = testModelWorkspace(['chicken', 'parked_sedan'], true);
  const [modelsPkg, ...restPkgs] = ws.packages;
  const manifest = {
    ...modelsPkg!.manifest,
    entries: [
      ...modelsPkg!.manifest.entries,
      { name: 'port_sailor', path: 'harbor/port_sailor.ashfox' },
    ],
  };
  const workspace = { ...JSON.parse(ws.cfg), packages: [{ ...modelsPkg!, manifest }, ...restPkgs] };
  const npcSrc = (source: string) => ({
    sourcePath: 'assets/worlds/npc.ashfox',
    files: [...ws.files, { path: sailorPath, source }],
    workspace,
  });
  const owner = {
    source: {
      id: 'npc_test',
      entryImports: [
        ...ws.entries.map((e) => ({ kind: 'model' as const, path: `../${e.path.slice(7)}` })),
        { kind: 'model' as const, path: `../${sailorPath.slice(7)}` },
      ],
    },
  };
  const bind = (id: string, clips: readonly string[]) => [{ id, clips, scale: 1 }];
  const clipsOf = (files: readonly { path: string; bytes: Uint8Array }[], id: string) => {
    const meta = files.find((f) => f.path === `npcs/${id}.bat.json`)!.bytes;
    return Object.keys(JSON.parse(Buffer.from(meta).toString('utf8')).clips).sort();
  };
  const binOf = (files: readonly { path: string; bytes: Uint8Array }[]) =>
    Buffer.from(files.find((f) => f.path === 'npcs/port_sailor.bat.bin')!.bytes);
  await assert.rejects(
    () => createWorldNpcCompiler()(owner, bind('port_sailor', NPC_CLIPS), npcSrc(noWork)),
    (e: unknown) => e instanceof Error && /port_sailor/.test(e.message) && /work/.test(e.message),
  );
  const shared = createWorldNpcCompiler();
  const baseOut = await createWorldNpcCompiler()(
    owner,
    bind('port_sailor', NPC_CLIPS),
    npcSrc(sailor),
  );
  const extraOut = await shared(owner, bind('port_sailor', NPC_CLIPS), npcSrc(extra));
  const altClips = ['idle', 'walk', 'sit', 'wave'];
  const waveOut = await shared(owner, bind('port_sailor', altClips), npcSrc(extra));
  const repeatOut = await shared(
    owner,
    bind('port_sailor', ['work', 'sit', 'walk', 'idle']),
    npcSrc(extra),
  );
  assert.deepEqual(clipsOf(extraOut, 'port_sailor'), [...NPC_CLIPS].sort());
  assert.deepEqual(clipsOf(waveOut, 'port_sailor'), [...altClips].sort());
  assert.deepEqual(binOf(extraOut), binOf(baseOut));
  assert.equal(repeatOut[0]!.bytes, extraOut[0]!.bytes);
  const misc = await shared(
    owner,
    [...bind('chicken', ['walk', 'peck']), ...bind('parked_sedan', [])],
    npcSrc(extra),
  );
  assert.deepEqual(clipsOf(misc, 'chicken'), ['peck', 'walk']);
  assert.deepEqual(
    misc.filter((f) => f.path.includes('parked_sedan')).map((f) => f.path),
    ['npcs/parked_sedan.glb'],
  );
};

runTests()
  .then(() => {
    console.log('worldparallel bundle parity tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
