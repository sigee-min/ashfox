import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { currentOf, publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { checkWorldFiles } from '../../../asset-build/src/bundle/regional/files';
import { verifyGeneration } from '../../../asset-build/src/bundle/regional/verify';
import { buildRegionalWorld } from '../../../asset-build/src/node/regionalBuild';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import { archivePack } from '../../../asset-build/src/packs/archive';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { assembleRegionalZip } from '../../../library/sdk/three/core/regionalZip';
import { regionalFacts } from '../../src/export/regionalFacts';
import * as regional from '../../src/compiler/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import * as wi from '../../src/project/world/intent';
import { parseGlb } from '../support/glb';
import { registerTest } from '../support/pending';
import {
  hall,
  KIT,
  access,
  ground,
  load,
  post,
  gridOf,
  scope,
  built,
  poolOf,
  hosted,
  NEAR,
  deliveryWorld,
  ready,
} from '../support/regionaldelivery';

/** A publication of a regional world is atomic, and the same input gives the same bytes (#3720). */
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
const lose = (start: string) => (o: spec.RegionalOutput) =>
  o.kind === 'index' && Buffer.from(o.bytes).toString().startsWith(start) ? [] : [o];
const truncate = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path === 'tiles/0_0_0.pack' ? [{ ...o, bytes: o.bytes.subarray(1) }] : [o];
type Fault = Partial<{ change: typeof truncate; diesAfter: number; cancelAfter: number }>;
const CASES: readonly (readonly [string, RegExp, Fault])[] = [
  ['a missing child', /0\/0\/0 is missing/, { change: lose('{"level":0,"x":0,"z":0') }],
  ['a truncated file', /bytes/, { change: truncate }],
  ['a killed worker', /worker died/, { diesAfter: 3 }],
  ['a cancel', /abort/i, { cancelAfter: 8 }],
];
// Its lamp is too plain to ship alone: it is only placed, then also declared as an entry.
const workspace = async (root: string) => {
  const std = '../../../library/std/asset/prop/village_lantern.ashfox';
  mkdirSync(join(root, 'a'));
  const write = (name: string, text: string | Buffer) => writeFileSync(join(root, name), text);
  write('a/lamp.ashfox', readFileSync(require.resolve(std)));
  write(
    'a/kit.ashfox',
    `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
    export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; }
    export prop lamp = "./lamp.ashfox"; export prop tree = "std/asset/tree/orchard_tree"; }`,
  );
  const world = (seed: number) =>
    write(
      'a/w.ashfox',
      `ashfox 1 world w { import "./kit.ashfox" as k; seed = ${seed}; block = 1m;
      eye_above = 32m; travel = (128m, 128m); projection_scale = 107;
      terrain ground { preset = k.land; size = (128m, 128m); }
      zone core { on = ground; scale = small; density = 0.3; }
      populate lamps { in = core; use = k.lamp; count = 3; }
      populate trees { in = core; use = k.tree; count = 3; }
      preview gate { at = (40m, 30m, 40m); target = (0m, 8m, 0m); } }`,
    );
  const declare = (delivered: boolean) => {
    const own = { name: 'village_lantern', path: 'lamp.ashfox' };
    const modules = ['kit', ...(delivered ? [] : ['lamp'])].map((name) => ({
      subpath: `./${name}`,
      path: `${name}.ashfox`,
    }));
    const entries = [{ name: 'w', path: 'w.ashfox' }, ...(delivered ? [own] : [])];
    const manifest = { format: 'ashfox-package', version: 1, dependencies: [], entries, modules };
    const packages = [{ name: 'p', root: 'a', manifest }];
    const head = { format: 'ashfox-workspace', version: 1, name: 'p', packages, exports: [] };
    const rest = { include: ['a/*.ashfox'], ignore: [], build: { directory: 'dist' } };
    write('.ashfoxworkspace', JSON.stringify({ ...head, ...rest }));
  };
  const build = (signal?: AbortSignal, toolchain = 'test') =>
    buildRegionalWorld(readSnapshot(join(root, 'a/w.ashfox')), toolchain, signal);
  world(1);
  declare(false);
  const first = await build();
  const read = (path: string) => readFileSync(join(first.directory, path));
  const { header, tiles } = spec.readRegionalIndex(read(spec.REGIONAL_INDEX_FILE).toString());
  for (const array of Object.values(header.arrays))
    for (const { path } of [array.base, array.mr, array.normal])
      spec.checkRegionalArrayFile(read(path), array, path);
  assert.equal(header.arrays.archetype?.uvScale, 65535 / 256, 'a UV step is 1/256 of a tile');
  for (const { id, maps, files: own } of header.archetypes) {
    const { doc } = parseGlb(read(own[0]!.path));
    assert.ok(!('images' in doc) && !('textures' in doc), `${id} holds an image`);
    for (const { attributes } of maps ? [] : doc.meshes!.flatMap((mesh) => mesh.primitives)) {
      const uv = doc.accessors![attributes.TEXCOORD_0!]!;
      assert.deepEqual([uv.componentType, uv.normalized], [5123, true], `${id} has float UVs`);
    }
  }
  assert.ok(header.arrays.archetype && header.archetypes.some((a) => a.maps?.length), 'maps');
  // Every placed tree is drawn by an archetype that still has its leaves.
  const kind = header.archetypes.findIndex(({ id }) => id === 'kit.tree');
  const standing = [...tiles.values()]
    .flatMap((tile) => (tile.level ? [] : placementsOf(first.directory, tile)))
    .filter((placed) => placed.archetype === kind);
  assert.equal(standing.length, 3, 'trees placed');
  const tree = parseGlb(read(header.archetypes[kind]!.files[0]!.path)).doc;
  const leaves = tree.materials!.findIndex(
    (m) => m.name === 'world_leaf_block' && m.alphaMode === 'MASK',
  );
  const leafy = tree.nodes.some(({ mesh }) =>
    tree.meshes[mesh ?? -1]?.primitives.some(
      (part) => part.material === leaves && tree.accessors[part.indices!]!.count > 0,
    ),
  );
  assert.ok(leaves >= 0 && leafy, 'a placed tree without leaves');
  const { generation, written, linked } = await build();
  assert.deepEqual([generation, written, linked], [first.generation, 0, 0], 'kept');
  const rebuilt = async (name: string, toolchain?: string) => {
    const again = await build(undefined, toolchain);
    assert.equal(again.generation, first.generation, name);
    assert.ok(again.written + again.linked > 0, `${name} was taken from the cache`);
  };
  // Kept on its bytes: not under other code, and not once a tile or its line has changed.
  await rebuilt('other code', 'other');
  const [tile] = [...tiles.values()];
  const changedPack = Buffer.from(read(tile!.pack.path));
  changedPack[0]! ^= 1;
  writeFileSync(join(first.directory, tile!.pack.path), changedPack);
  await rebuilt('a changed tile');
  const index = read(spec.REGIONAL_INDEX_FILE).toString();
  writeFileSync(
    join(first.directory, spec.REGIONAL_INDEX_FILE),
    index.replace('"placements":', '"placements": '),
  );
  await rebuilt('a changed line');
  const late = new AbortController();
  setImmediate(() => late.abort());
  await assert.rejects(build(late.signal), { code: 'build.cancelled' });
  const output = join(root, 'dist/worlds/w');
  const unmoved = (name: string) => {
    assert.equal(currentOf(output)?.generation, first.generation, `${name} moved the generation`);
    assert.ok(!readdirSync(output).some((f) => f.startsWith('.staging-')), `${name} left staging`);
  };
  declare(true);
  await assert.rejects(build(), { code: 'quality.gate' });
  // A refusal is not remembered as a pass.
  await assert.rejects(build(), { code: 'quality.gate' });
  unmoved('a refused entry');
  declare(false);
  world(2);
  const cancel = new AbortController();
  setImmediate(() => cancel.abort());
  await assert.rejects(build(cancel.signal), { code: 'build.cancelled' });
  unmoved('a cancelled build');
};
/** Every name a world and its pack give, changed; strings keep their paths. */
const renamed = (text: string): string => {
  const names =
    /"[^"]*"|\b(w|k|ground|core|main|homes|lamps|gate|coast|bay|gravel|a|ink|grit|hall|post)\b/g;
  return text.replace(names, (match, name) => (name ? `${name}_x` : match));
};
/** The things a tile lists as standing on it. */
const placementsOf = (directory: string, { pack, sections }: spec.RegionalTileRecord) => {
  const { offset, length } = sections.placements ?? { offset: 0, length: 0 };
  const listed = readFileSync(join(directory, pack.path)).subarray(offset, offset + length);
  return JSON.parse(listed.toString() || '[]') as spec.RegionalPlacement[];
};
/** What every tile draws, without the names its objects carry. */
const shapesOf = (directory: string) => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  return [...spec.readRegionalIndex(text).tiles.values()].map((tile) => {
    const placed = placementsOf(directory, tile).map(({ id, ...at }) => at);
    return [tile.pack.path, tile.sections.mesh?.sha256, tile.sections.height?.sha256, placed];
  });
};
/** A file over the cap lies in parts; tried below, at and above the size of the scene file. */
const inParts = async (world: delivery.RegionalWrite, whole: string, root: string) => {
  const kept = join(whole, 'generations', currentOf(whole)!.generation);
  const [size, indexSize] = ['scene.json', spec.REGIONAL_INDEX_FILE].map(
    (name) => statSync(join(kept, name)).size,
  ) as [number, number];
  const factsOf = (read: (path: string) => Uint8Array) => {
    const { generation, ...facts } = regionalFacts(read);
    assert.ok(generation);
    return facts;
  };
  const expected = factsOf((path) => readFileSync(join(whole, path)));
  for (const partBytes of [size + 1, size, size - 1]) {
    const out = mkdtempSync(join(root, 'parts-'));
    const outputs = delivery.writeRegional({ ...world, partBytes });
    const { directory } = await publishRegional(out, outputs, { partBytes });
    const cut = partBytes < size;
    assert.equal(existsSync(join(directory, 'scene.json')), !cut);
    assert.equal(Boolean(currentOf(out)!.indexParts), indexSize > partBytes);
    const names = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((name) =>
      statSync(join(out, name)).isFile(),
    );
    const files = names.map((path) => ({ path, bytes: readFileSync(join(out, path)) }));
    const zip = archivePack('world', 'world', true, files, 0).at(-1)!;
    const read = unzipSync(zip.bytes);
    checkWorldFiles(Object.keys(read), (path) => read[path]!);
    assert.deepEqual(
      factsOf((path) => read[path]!),
      expected,
    );
    if (!cut) continue;
    await hosted(out);
    // The ZIP of the SDK holds the directory as it lies.
    const fetchFn = (async (url: string) =>
      new Response(readFileSync(join(out, url)))) as typeof fetch;
    const packed = await assembleRegionalZip('current.json', { fetchFn, prefix: 'w' });
    const entries = unzipSync(new Uint8Array(await packed.arrayBuffer()));
    assert.deepEqual(Object.keys(entries).sort(), names.map((name) => `w/${name}`).sort());
    assert.ok(names.every((name) => readFileSync(join(out, name)).equals(entries[`w/${name}`]!)));
    const [first, second] = ['000', '001'].map((at) => `scene.json.part-${at}.bin`);
    const parts = currentOf(out)!.indexParts;
    writeFileSync(join(directory, first!), 'x');
    const pointer = { generation: currentOf(out)!.generation, indexParts: parts };
    await assert.rejects(verifyGeneration(directory, pointer), /part-000\.bin does not match/);
    await assert.rejects(verifyGeneration(directory, pointer, null), /part-000\.bin does not/);
    rmSync(join(directory, second!));
    const rest = Object.keys(read).filter((path) => !path.endsWith(second!));
    assert.throws(() => checkWorldFiles(rest, (path) => read[path]!), /part-001\.bin is missing/);
  }
};

const run = async (): Promise<void> => {
  await ready();
  const { input, plan, world } = deliveryWorld(NEAR);
  const root = mkdtempSync(join(tmpdir(), 'ashfox-publish-'));
  try {
    // A fault of the bytes is put into those of this publication: the writer does not run again.
    const written: spec.RegionalOutput[] = [];
    async function* kept() {
      for await (const output of delivery.writeRegional(world)) {
        written.push(output);
        yield output;
      }
    }
    const first = await publishRegional(root, kept());
    for (const [name, refused, { change, diesAfter, cancelAfter }] of CASES) {
      const cancel = new AbortController();
      async function* outputs() {
        if (change) {
          for (const output of written) yield* change(output);
          return;
        }
        const pool = diesAfter === undefined ? undefined : poolOf(diesAfter);
        let count = 0;
        const fault = { ...world, poolOf: pool, signal: cancel.signal };
        for await (const output of delivery.writeRegional(fault)) {
          if ((count += 1) === cancelAfter) cancel.abort();
          yield output;
        }
      }
      await assert.rejects(
        publishRegional(root, outputs(), { signal: cancel.signal }),
        refused,
        name,
      );
      const current = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8'));
      assert.equal(current.generation, first.generation, `${name} moved the current generation`);
    }
    const files = [{ role: 'exterior.glb', bytes: unread }];
    const text = delivery.writeRegional({ ...world, archetypeOf: async () => ({ files }) });
    await assert.rejects(publishRegional(root, text), /"kit\.hall" has no exterior\.glb model/);
    const mine = load('a/kit.ashfox', renamed(KIT)).pack!;
    const draftOf = wi.parseWorldIntent(renamed(NEAR), 'a/world.ashfox').draft!;
    const namedIntent = wi.resolveWorldIntent(draftOf, [mine.module]).intent!;
    const named = { ...input, intent: namedIntent, packs: [mine, load(ground).pack!] };
    const replanned = regional.planRegionalWorld(named);
    assert.ok(replanned.ok, JSON.stringify(replanned));
    const twin = await publishRegional(
      mkdtempSync(join(root, 'named-')),
      delivery.writeRegional({
        ...world,
        input: named,
        plan: replanned.plan,
        scene: delivery.resolveRegionalScene(named, replanned.plan, {
          scope,
          read: access.read,
          gridOf,
        }),
      }),
    );
    assert.notEqual(twin.generation, first.generation, 'nothing was renamed');
    assert.deepEqual(shapesOf(twin.directory), shapesOf(first.directory), 'a name shaped a tile');
    // The order in which a structure names its models does not reach the index.
    const turned = { structure: { ...built, props: [...built.props].reverse() } };
    const reversed = delivery.writeRegional({ ...world, archetypeOf: async () => turned });
    assert.equal((await publishRegional(root, reversed)).generation, first.generation);
    // Stated block settings reach the ground array, which the header names before any tile.
    const groundOf = async (blocks: typeof DEFAULT_ASHFOX_SETTINGS.blocks) => {
      const outputs = delivery.writeRegional({ ...world, input: { ...input, blocks } });
      for await (const { kind, bytes } of outputs)
        if (kind === 'index') return JSON.parse(new TextDecoder().decode(bytes)).arrays.terrain;
    };
    const few = { ...DEFAULT_ASHFOX_SETTINGS.blocks, maxColors: 3 };
    const index = readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8');
    const { terrain } = spec.readRegionalIndex(index).header.arrays;
    assert.notEqual((await groundOf(few)).base.sha256, terrain!.base.sha256);
    const counted = (given: delivery.RegionalContext) => poolOf(Infinity)(given);
    const fourWorkers = delivery.writeRegional({ ...world, poolOf: counted });
    const again = await publishRegional(root, fourWorkers);
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
    await inParts(world, root, mkdtempSync(join(root, 'split-')));
    await workspace(mkdtempSync(join(root, 'workspace-')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
