import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentOf } from '../../../asset-build/src/bundle/regional/publish';
import { buildRegionalWorld } from '../../../asset-build/src/node/regionalBuild';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { parseGlb } from '../support/glb';
import { withDelivery } from './regionalfaces';
import { placementsOf } from './regionaldelivery';

/** A workspace build keeps a generation by the bytes of its inputs and publishes it whole. */
// Its lamp is too plain to ship alone: it is only placed, then also declared as an entry.
export const workspace = (check: 'inputs' | 'files') =>
  withDelivery(async (root) => {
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
      eye_above = 32m; travel = (128m, 128m); projection_scale = 1;
      terrain ground { preset = k.land; size = (64m, 64m); }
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
    const rebuilt = async (name: string, toolchain?: string) => {
      const again = await build(undefined, toolchain);
      assert.equal(again.generation, first.generation, name);
      assert.ok(again.written + again.linked > 0, `${name} was taken from the cache`);
    };
    if (check === 'files') {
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
      return;
    }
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
    const lamp = header.archetypes.find((a) => a.id === 'kit.lamp')!;
    assert.ok(header.arrays.archetype && lamp.batch?.surfaces.length && !lamp.maps);
    for (const { page } of lamp.batch.surfaces) assert.ok(header.propPages?.[page]);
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
    // Kept on its bytes: not under other code, and not once a tile or its line has changed.
    await rebuilt('other code', 'other');
    const late = new AbortController();
    setImmediate(() => late.abort());
    await assert.rejects(build(late.signal), { code: 'build.cancelled' });
    const output = join(root, 'dist/worlds/w');
    const unmoved = (name: string) => {
      assert.equal(currentOf(output)?.generation, first.generation, `${name} moved the generation`);
      assert.ok(
        !readdirSync(output).some((f) => f.startsWith('.staging-')),
        `${name} left staging`,
      );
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
  });
