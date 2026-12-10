import assert from 'node:assert/strict';
import { compileWorldLifeModels } from '../../../asset-build/src/node/worldImports';
import { loadBundledStdLibrary } from '../../../asset-build/src/node/stdlib';
import { bakeModelCrowdBat, openAssetProject } from '../../src';
import { prepareDirectoryWorld } from '../../src/compiler/directory/world';
import { collectEntryClosure } from '../../src/project/directory/closure';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { inspectNativeSource } from '../../src/project/directory/source';
import {
  HAMLET_MODEL_PATH,
  HAMLET_WORKSPACE,
  HAMLET_WORLD_PATH,
  hamletFiles,
} from '../support/hamlet';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';

// Showcase townsfolk archetypes bake deterministic 15 fps crowd BATs with the canonical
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

const compiled = sliceShowcaseWorkspaceCached({ models: NPC_ARCHETYPES });
for (const name of NPC_ARCHETYPES) {
  const product = compiled.products.find((p) => p.entry.entryName === name);
  assert.ok(product, `missing showcase product ${name}`);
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

const testHamletCompilesItsNpcs = async (): Promise<void> => {
  const files = hamletFiles();
  const world = compileHamlet(files);
  assert.deepEqual(world.worldState.life?.archetypes, ['npc_villager']);
  const sidecars = await hamletSidecars(files);
  assert.deepEqual(
    sidecars.map((f) => f.path),
    ['npcs/npc_villager.glb', 'npcs/npc_villager.bat.bin', 'npcs/npc_villager.bat.json'],
  );
  assert.equal(Buffer.from(sidecars[0]!.bytes).toString('utf8', 0, 4), 'glTF');
  const meta = JSON.parse(Buffer.from(sidecars[2]!.bytes).toString('utf8'));
  assert.deepEqual(Object.keys(meta.clips).sort(), ['idle', 'sit', 'walk', 'work']);
  const again = await hamletSidecars(files);
  assert.ok(
    again.every((f, i) => f.bytes === sidecars[i]!.bytes),
    'an archetype compiles once per build, however many worlds import it',
  );
};

const testHamletWithoutArchetypeFailsClosed = async (): Promise<void> => {
  assert.throws(
    () => compileHamlet(hamletFiles(false)),
    /resident archetypes for world "hamlet".*missing npc_villager/,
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
    /World "hamlet" residents need archetype "npc_villager" but no model import provides it/,
  );
};

/** Editing an imported archetype model reaches the world's cache key and its npcs/ sidecars. */
const testHamletNpcEditsInvalidate = async (): Promise<void> => {
  const files = hamletFiles();
  const metaByPath = new Map(files.map((f) => [f.path, inspectNativeSource(f.source, f.path)]));
  for (const [path, file] of withStd([])) {
    metaByPath.set(path, inspectNativeSource(file.source, path));
  }
  const closure = collectEntryClosure(
    HAMLET_WORLD_PATH,
    'world',
    HAMLET_WORKSPACE.packages,
    metaByPath,
  );
  assert.ok(
    closure && closure.includes(HAMLET_MODEL_PATH),
    'the world closure hashes its archetype model',
  );
  assert.ok(closure.includes('assets/module/kit/motion.ashfox'), 'and the packages it imports');
  const before = await hamletSidecars(files);
  const after = await hamletSidecars(hamletFiles(true, '#8a5d3f, #b4835e, #d6a982'));
  assert.notEqual(
    Buffer.compare(Buffer.from(before[0]!.bytes), Buffer.from(after[0]!.bytes)),
    0,
    'a repainted archetype rebuilds its sidecars',
  );
};

const pending = (async () => {
  await testHamletCompilesItsNpcs();
  await testHamletWithoutArchetypeFailsClosed();
  await testHamletNpcEditsInvalidate();
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
