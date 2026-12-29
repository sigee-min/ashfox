import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { WORLD_TERRAIN_ARRAY_PROFILE } from '../../../library/sdk/spec/worldDelivery';
import { currentOf } from '../../../asset-build/src/bundle/regional/publish';
import { buildRegionalWorld } from '../../../asset-build/src/node/regionalBuild';
import { readSnapshot } from '../../../asset-build/src/node/snapshot';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { decodePrimitive, parseGlb } from '../support/glb';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { loadStdLibsCached } from './stdlibs';
import { withDelivery } from './regionalfaces';
import { placementsOf } from './regionaldelivery';

/** A workspace build keeps a generation by the bytes of its inputs and publishes it whole. */
// Its lamp is too plain to ship alone: it is only placed, then also declared as an entry.
export const workspace = (check: 'inputs' | 'files' | 'reuse') =>
  withDelivery(async (root) => {
    const std = '../../../library/std/asset/prop/village_lantern.ashfox';
    mkdirSync(join(root, 'a'));
    const write = (name: string, text: string | Buffer) => writeFileSync(join(root, name), text);
    write('a/lamp.ashfox', readFileSync(require.resolve(std)));
    write(
      'a/kit.ashfox',
      `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
    export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; }
    export prop lamp = "./lamp.ashfox"; export prop tree = "std/asset/tree/orchard_tree";
    export curve thin { distance = [0b]; cover = [0.3]; between = step; } }`,
    );
    const world = (seed: number, lamps = 3) =>
      write(
        'a/w.ashfox',
        `ashfox 1 world w { import "./kit.ashfox" as k; seed = ${seed}; block = 1m;
      eye_above = 32m; travel = (128m, 128m); projection_scale = 1;
      terrain ground { preset = k.land; size = (64m, 64m); }
      zone core { on = ground; scale = small; density = k.thin; }
      populate lamps { in = core; use = k.lamp; count = ${lamps}; }
      populate trees { in = core; use = k.tree; count = 3; }
      preview gate { at = (40m, 30m, 40m); target = (0m, 8m, 0m); } }`,
      );
    const declare = (delivered: boolean, extra: string[] = []) => {
      const own = { name: 'village_lantern', path: 'lamp.ashfox' };
      const modules = ['kit', ...extra, ...(delivered ? [] : ['lamp'])].map((name) => ({
        subpath: `./${name}`,
        path: `${name}.ashfox`,
      }));
      const entries = [{ name: 'w', path: 'w.ashfox' }, ...(delivered ? [own] : [])];
      const manifest = { format: 'ashfox-package', version: 1, dependencies: [], entries, modules };
      const packages = [{ name: 'p', root: 'a', manifest }];
      const head = {
        libraries: [{ name: 'std' }],
        format: 'ashfox-workspace',
        version: 1,
        name: 'p',
        packages,
        exports: [],
      };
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
    const lampText = readFileSync(require.resolve(std), 'utf8');
    if (check === 'reuse') {
      // Every published mip must match an independent frame, whatever ran on its worker first.
      const params = { [constants.ZSTD_c_compressionLevel]: WORLD_TERRAIN_ARRAY_PROFILE.zstdLevel };
      for (const path of readdirSync(join(first.directory, 'textures'))) {
        const bytes = read(join('textures', path));
        for (let level = 0; level < bytes.readUInt32LE(40); level++) {
          const index = 80 + level * 24;
          const start = Number(bytes.readBigUInt64LE(index));
          const size = Number(bytes.readBigUInt64LE(index + 8));
          const frame = bytes.subarray(start, start + size);
          assert.deepEqual(frame, zstdCompressSync(zstdDecompressSync(frame), { params }), path);
        }
      }
      // One edited chunk rebuilds its tiles alone, an edited model its archetype and layers.
      world(1, 2);
      const { reuse: local } = await build();
      assert.ok(local.tile.hits && local.tile.misses);
      assert.equal(local.archetype.misses + local.layer.misses, 0);
      write(
        'a/lamp.ashfox',
        lampText.replace('42u', '41u').replace('roughness=0.26', 'roughness=0.43'),
      );
      const edited = await build();
      const { archetype, layer } = edited.reuse;
      assert.equal(archetype.misses, 1);
      assert.ok(archetype.hits && layer.hits && layer.misses);
      const world1 = readSnapshot(join(root, 'a/w.ashfox'));
      const clean = await buildRegionalWorld(world1, 'test', undefined, { noCache: true });
      assert.equal(edited.generation, clean.generation);
      for (const kind of ['tile', 'archetype', 'layer'] as const) {
        const { hits, misses, rebuiltBytes } = edited.reuse[kind];
        assert.equal(hits + misses, clean.reuse[kind].misses);
        assert.equal(rebuiltBytes > 0, misses > 0);
      }
      return;
    }
    if (check === 'files') {
      const [tile] = [...tiles.values()];
      const changedPack = Buffer.from(read(tile!.pack.path));
      changedPack[0]! ^= 1;
      writeFileSync(join(first.directory, tile!.pack.path), changedPack);
      const cache = join(root, '.ashfox-cache');
      for (const name of readdirSync(cache).filter((file) => file.endsWith('.bin'))) {
        const bytes = readFileSync(join(cache, name));
        bytes[bytes.length - 1]! ^= 1;
        writeFileSync(join(cache, name), bytes);
      }
      await rebuilt('a changed tile and corrupt cache');
      const index = read(spec.REGIONAL_INDEX_FILE).toString();
      writeFileSync(
        join(first.directory, spec.REGIONAL_INDEX_FILE),
        index.replace('"placements":', '"placements": '),
      );
      await rebuilt('a changed line');
      return;
    }
    for (const array of Object.values(header.arrays)) {
      assert.equal(array.tilePx, 128);
      for (const { path } of [...array.base.files, ...array.mr.files, ...array.normal.files])
        spec.checkRegionalArrayFile(read(path), array, path);
    }
    assert.equal(header.arrays.archetype?.uvScale, 65535 / 256, 'a UV step is 1/256 of a tile');
    for (const { id, maps, files, fragments } of header.archetypes) {
      const geometry = fragments
        ? Object.values(fragments)
            .flat()
            .map((f) => f.file)
        : files.filter((f) => f.role === 'exterior.glb');
      for (const { path } of geometry) {
        const { doc } = parseGlb(read(path));
        assert.ok(!('images' in doc) && !('textures' in doc), `${id} holds an image`);
        for (const { attributes } of maps ? [] : doc.meshes!.flatMap((mesh) => mesh.primitives)) {
          const uv = doc.accessors![attributes.TEXCOORD_0!]!;
          assert.deepEqual([uv.componentType, uv.normalized], [5123, true], `${id} has float UVs`);
        }
      }
    }
    const lamp = header.archetypes.find((a) => a.id === 'kit.lamp')!;
    const [member] = lamp.lights![0]!.members;
    const target = lamp.targets![member!.target]!;
    assert.equal(target.key, member!.id);
    const elements = (ranges: readonly spec.EmitterRange[]) => ranges.reduce((n, r) => n + r[3], 0);
    assert.equal(elements(target.faces), 36);
    const { doc, bin } = parseGlb(read(lamp.files[0]!.path));
    const [mesh, part, firstIndex, count] = target.faces[0]!;
    const globe = decodePrimitive(
      doc,
      bin,
      doc.nodes.find((n) => n.mesh === mesh)!,
      part,
    );
    const ys = globe.indices
      .slice(firstIndex, firstIndex + count)
      .map((i) => Math.round(globe.positions[3 * i + 1]! * 16));
    assert.deepEqual([...new Set(ys)].sort(), [59, 66]);
    assert.equal(
      elements(target.exclude),
      doc
        .meshes!.flatMap((m) => m.primitives)
        .reduce((n, p) => n + doc.accessors![p.indices!]!.count, 0),
    );
    assert.ok(header.arrays.archetype && lamp.batch?.surfaces.length && !lamp.maps);
    for (const { page } of lamp.batch.surfaces) assert.ok(header.propPages?.[page]);
    // Every placed tree is drawn by an archetype that still has its leaves.
    const kind = header.archetypes.findIndex(({ id }) => id === 'kit.tree');
    const standing = [...tiles.values()]
      .flatMap((tile) => (tile.level ? [] : placementsOf(first.directory, tile)))
      .filter((placed) => placed.archetype === kind);
    assert.equal(standing.length, 3, 'trees placed');
    const tree = parseGlb<GltfDocument>(
      read(header.archetypes[kind]!.fragments!.distant[0]!.file.path),
    ).doc;
    const leaves = tree.materials!.findIndex(
      (m) => m.extras?.ashfoxRole === 'leaf_block' && m.alphaMode === 'MASK',
    );
    const leafy = tree.nodes.some(({ mesh }) =>
      tree.meshes![mesh ?? -1]?.primitives.some(
        (part) => part.material === leaves && tree.accessors![part.indices!]!.count > 0,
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
    const second =
      'anchor second : std.toggle_light { at = (0u, 0u, 0u); color = "#ffd080"; intensity = 12; radius = 6; } ';
    for (const [source, reason] of [
      [lampText.replace('anchor glow', second + 'anchor glow'), /ambiguous luminous parts/],
      [lampText.replace('lamp/root/globe', 'lamp/root/renamed'), /invalid emitter part/],
      [lampText.replace('lamp/root/globe', 'lamp/root/globe lamp/root/globe'), /repeats a part/],
    ] as const) {
      write('a/lamp.ashfox', source);
      await assert.rejects(build(), reason);
    }
    const sources = loadStdLibsCached();
    const rig = sources.get('std/model/rig/flame')!;
    write('a/fire.ashfox', rig.replace('joint tip { parent = root', 'joint tip { parent = flame'));
    const localRig = (name: string) =>
      sources.get('std/asset/furniture/' + name)!.replace('std/model/rig/flame', './fire.ashfox');
    const twin = localRig('candle')
      .replace('std/asset/furniture/taper', './taper.ashfox')
      .replace(/.*states \{.*\n/, '')
      .replace(
        'anchor glow',
        'anchor peer : std.toggle_light { at = (3u, 6u, 0u); color = "#ffd080"; intensity = 12; radius = 6; emits = "body/root/peer"; } anchor glow',
      )
      .replace('emission =', 'emits = "body/tip/flame_top"; emission =')
      .replace(/.*track tip\..*\n/g, '')
      .replace(
        'track flame.scale',
        'track root.rotation { key 0s = (0deg,0deg,0deg) linear; key 0.4s = (0deg,20deg,0deg) linear; key 0.8s = (0deg,0deg,0deg) linear; } track flame.scale',
      );
    const taper = localRig('taper')
      .replace(
        'cube wax',
        'cube peer { at = (3u, 5u, 0u); size = (1u, 1u, 1u); surface = glow.flame_tip; } cube wax',
      )
      // Keep the body as unclaimed decoration on the root, leaving the flame joint unweighted.
      .replace(/(}\s*bone flame \{)(\s*cube flame_base.*)/, '$2$1');
    declare(false, ['fire', 'taper']);
    write('a/taper.ashfox', taper);
    write('a/lamp.ashfox', twin);
    const { directory } = await build();
    const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
    const pair = spec.readRegionalIndex(text).header.archetypes.find((a) => a.id === 'kit.lamp')!;
    const faces = pair.lights!.map(({ id, members }) => [
      id,
      elements(pair.targets![members[0]!.target]!.faces),
    ]);
    assert.deepEqual(faces, [
      ['glow', 36],
      ['peer', 36],
    ]);
    const { doc: model } = parseGlb<GltfDocument>(
      readFileSync(join(directory, pair.files[0]!.path)),
    );
    const owner = pair.targets!.find((t) => t.key === 'glow')!;
    assert.deepEqual(pair.targets!.find((t) => t.key === 'peer')!.joints, []);
    const parent = model.nodes.findIndex((n) => n.name === 'flame');
    const [child] = model.nodes[parent]!.children!;
    assert.deepEqual(owner.joints, [parent]);
    assert.ok(
      model.skins![0]!.joints.includes(child!) && !model.skins![0]!.joints.includes(parent),
    );
    spec.checkRegionalGeometry(pair, false, model);
    assert.throws(
      () => spec.checkRegionalGeometry(pair, false, { ...model, animations: [] }),
      /joint/,
    );
    write('a/lamp.ashfox', twin.replace('body/root/peer', 'body/tip/flame_top'));
    await assert.rejects(build(), /conflicting emitter part/);
  });
