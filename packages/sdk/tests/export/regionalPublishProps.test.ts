import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import * as THREE from 'three';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import { checkWorldFiles } from '../../../asset-build/src/bundle/regional/files';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import {
  regionalBlockModels,
  regionalModel,
} from '../../../asset-build/src/node/regionalArchetype';
import { createDiskCache } from '../../../asset-build/src/node/diskCache';
import { checkWorld, worldGenerationFiles } from '../../../asset-build/src/node/regionalBuild';
import { worldContent } from '../../../library/sdk/content/worldLife';
import { openVoxelWorld } from '../../../library/sdk/three/core/voxel/operations';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as compiler from '../../../engine-core/src/exports/regional';
import { virtualLibraryLogicalPath } from '../../../engine-core/src/project/stdlib/resolve';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../engine-core/src/settings';
import { decodePrimitive, parseGlb } from '../../../engine-core/tests/support/glb';
import { registerTest } from '../../../engine-core/tests/support/pending';
import * as rd from '../support/regionaldelivery';
import { withDelivery } from '../../../engine-core/tests/support/regionalfaces';
import { COAST_TERRAIN, STREETS, quaySource, regionalSource } from '../support/regionalworld';
import { openWorld } from '../support/regionalworld';
import { loadStdLibsCached } from '../../../engine-core/tests/support/stdlibs';

registerTest(
  withDelivery(async (root) => {
    // Street publication: archive covered window panes, barrel block model, hedges, and street lamps.
    const std = loadStdLibsCached();
    const arm = std.get('std/asset/street/arm_post')!;
    const directions = ['north', 'east', 'south', 'west'];
    const posts = [...directions, 'modern_streetlight', 'wall_lantern'];
    const lampFiles = Object.fromEntries(
      posts.map((id) => [
        'a/' + id + '.ashfox',
        directions.includes(id)
          ? arm.replace('forward = north;', 'forward = ' + id + ';')
          : std.get('std/asset/street/' + id)!,
      ]),
    );
    const pack = rd.COMPACT_KIT.replace(
      'export prop post = "./post.ashfox";',
      'export prop candle = "std/asset/furniture/candle"; export prop hedge = "std/asset/nature/hedge"; ' +
        posts.map((id) => `export prop ${id} = "./${id}.ashfox";`).join(' '),
    );
    const lamp = 'at lamp { use = k.candle; position = (-33b, 4b, -32b); facing = west; }';
    const street = rd.COMPACT.replace(
      /populate lamps[^}]+}/,
      lamp +
        ' at fixed { use = k.north; position = (-16.25m, 24.5m, 0m); facing = east; mount = floating; } ' +
        'populate hedge { along = main; use = k.hedge; spacing = 1b; } ' +
        posts.map((id) => `populate ${id} { in = core; use = k.${id}; count = 32; }`).join(' '),
    );
    const openStreet = (source: string) =>
      compiler.openRegionalWorld(
        regionalSource({
          'a/kit.ashfox': pack.replace(
            'module kit {',
            'module kit { import "std/asset/furniture/barrel" as barrel;',
          ),
          'a/w.ashfox': source,
          'a/kiln.ashfox': readFileSync(
            join(__dirname, '../../../../docs/showcase/assets/structures/cliff_archive.ashfox'),
            'utf8',
          )
            .replace(
              'structure cliff_archive {',
              'structure cliff_archive { import "std/asset/furniture/book_stack" as books;',
            )
            .replace(
              'place folios',
              'scatter pile { query = { all = [minimal_books]; }; on = reading; count = 1; } place folios',
            )
            .replace('../module/quay/', './')
            .replace('(13b, 24b, 18b)', '(17b, 24b, 18b)')
            .replace(
              'room gallery {',
              `room wing {
            from = (10b, 2b); size = (6b, 7b); kind = storage;
            plinth = wall; wall = wall; floor = wall; ceiling = boards; frame = post;
          } room gallery {`,
            )
            .replace(
              'palette {',
              'palette { shared = solids.block_sea_lantern; upright = trees.block_oak_log; across = trees.block_dark_oak_log(axis = x);',
            )
            .replace(
              '  anchor entrance',
              `  set { at = (3b, 1b, 16b); block = upright; }
            box { from = (7b, 1b, 16b); to = (9b, 1b, 16b); block = wall; }
            box { from = (8b, 1b, 15b); to = (8b, 1b, 17b); block = wall; }
            set { at = (8b, 1b, 16b); block = across; }
            set { at = (10b, 2b, 4b); block = shared; }
            anchor entrance`,
            )
            .replace('solids.block_deepslate_bricks', 'solids.block_terracotta')
            .replace('solids.block_bookshelf', 'solids.block_barrel'),
          'a/quay.ashfox': quaySource(),
          ...lampFiles,
        }),
        worldContent(),
      );
    // A refusal compiles its workspace anew: its kit holds the lamp alone.
    const bare = `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN}
      export prop candle = "std/asset/furniture/candle"; ${STREETS} }`;
    const lampOnly = rd.COMPACT.replace(/place homes[^}]+}/, '').replace(/populate [^}]+}/, lamp);
    for (const [from, to, reason] of [
      ['-33b, 4b', '-33.5b, 4b', /integral/],
      ['-33b, 4b', '-33b, 12b', /support/],
      ['-33b, 4b', '-129b, 4b', /outside/],
      [/at lamp ([^}]+})/, '$& at duplicate $1', /clearance/],
    ] as const) {
      const files = { 'a/kit.ashfox': bare, 'a/w.ashfox': lampOnly.replace(from, to) };
      const opened = compiler.openRegionalWorld(regionalSource(files), worldContent());
      assert.throws(() => opened.layOut(), reason);
    }
    const streetWorld = openStreet(street);
    const town = streetWorld.layOut();
    const world = {
      encode: rd.encode,
      ...town,
      placeable: [
        ...streetWorld.placeable(),
        virtualLibraryLogicalPath('std/asset/furniture/barrel'),
      ],
      ...regionalBlockModels(streetWorld, town.modelAt, (_, model) =>
        regionalModel(rd.propCache, model, false),
      ),
      archetypeOf: (id: string) => regionalModel(rd.propCache, town.objectOf(id).object, false),
    };
    const { directory } = await publishRegional(
      join(root, 'street'),
      compiler.writeRegional(world),
    );
    const { header: road, tiles: roadTiles, text } = rd.readIndex(directory);
    // The header is the first index chunk, written before any tile: no second publication.
    const headerOf = async (over: Partial<typeof world>) => {
      for await (const { kind, bytes } of compiler.writeRegional({ ...world, ...over }))
        if (kind === 'index') return new TextDecoder().decode(bytes);
      throw new Error('no header');
    };
    // The order in which a structure names its models does not reach the index.
    const archetypeOf = async (id: string) => {
      const model = await world.archetypeOf(id);
      if (id !== 'kit.hall' || !('structure' in model)) return model;
      const props = [...model.structure.props].reverse();
      assert.notDeepEqual(props, model.structure.props);
      return { ...model, structure: { ...model.structure, props } };
    };
    assert.equal((await headerOf({ archetypeOf })).trim(), text.slice(0, text.indexOf('\n')));
    // Stated block settings reach the ground array of the header.
    const blocks = { ...DEFAULT_ASHFOX_SETTINGS.blocks, maxColors: 3 };
    const few = JSON.parse(await headerOf({ input: { ...world.input, blocks } }));
    assert.notDeepEqual(few.arrays.terrain.base, road.arrays.terrain.base);
    const archive = road.archetypes.find(({ id }) => id === 'kit.hall')!;
    const { materials, bricks } = archive.voxels!;
    // A lamp in the wall of two rooms lights the smaller one.
    const shared = archive.lights!.find((l) => l.members.some((m) => m.id === 'light_10_2_4'))!;
    assert.match(shared.room!, /\/wing$/);
    const occupied = new Set(bricks.map((b) => b.at.join('/')));
    const { exterior, interior } = archive.fragments!;
    for (const { id } of [...exterior, ...interior])
      assert.ok(occupied.has(id.split('/').slice(1).join('/')), id);
    assert.ok(exterior.some((f) => f.max[0] > 16) && bricks.every((b) => b.at[0] === 0));
    const { glowFrom } = road.arrays.archetype!;
    assert.ok(materials.some(({ block }) => block === 'structure:barrel'));
    for (const { flags } of archive.voxels!.collisions)
      assert.ok(!(flags & 2 && flags & 8), 'a sky blocker cannot sample its own cell');
    for (const [wood, side] of [
      ['oak', 'ArchOakLogSurface'],
      ['dark_oak', 'ArchDarkOakLogSurface'],
    ]) {
      const logs = materials.filter((m) => m.block.startsWith('structure:' + wood + '_log'));
      assert.deepEqual(
        new Set(logs.map((m) => m.surface)),
        new Set([side, 'Block_' + wood + '_log_top']),
      );
      assert.equal(new Set(logs.map((m) => m.layer)).size, 2);
      assert.ok(logs.every((m) => m.layer !== null && m.layer < glowFrom));
    }
    const pane = materials.find((m) => m.surface === 'ArchWindowGlowSurface');
    assert.ok(pane?.emission && pane.layer !== null && pane.layer >= glowFrom);
    for (const [id, surface] of [
      ['terracotta', 'ArchTerracottaSurface'],
      ['stone_bricks', 'ArchStoneBrickSurface'],
    ]) {
      const faces = materials.filter(({ block }) => block === 'structure:' + id);
      assert.ok(faces.length);
      for (const face of faces) {
        assert.equal(face.surface, surface);
        assert.equal(road.arrays.archetype!.layers[face.layer!]!.borderLayer, -1);
      }
    }
    assert.equal(road.archetypes.filter(({ id }) => id === 'barrel').length, 1);
    const streetRoot = join(root, 'street');
    const names = rd.listFiles(streetRoot);
    const read = (name: string) => readFileSync(join(streetRoot, name));
    checkWorldFiles(names, read);
    const { assets } = JSON.parse(
      readFileSync(join(directory, 'game-assets/manifest.json'), 'utf8'),
    );
    const books = assets.find(({ id }: { id: string }) => id === 'book_stack');
    assert.deepEqual(books.block.boxes, [
      [6, 0, 7, 9, 3, 10],
      [7, 3, 7.5, 8, 5, 9.5],
    ]);
    assert.throws(
      () =>
        checkWorldFiles(names, (name) =>
          name.endsWith(spec.REGIONAL_INDEX_FILE)
            ? Buffer.from(read(name).toString().replace('structure:barrel', 'barrel'))
            : read(name),
        ),
      /ambiguous block barrel/,
    );
    const placements = [...roadTiles.values()].flatMap((tile) =>
      tile.level ? [] : rd.placementsOf(directory, tile),
    );
    assert.ok([...roadTiles.values()].some((t) => t.voxels?.blocks?.includes('candle')));
    assert.ok(!placements.some((p) => p.id.includes('at:lamp')));
    const fixed = placements.filter((p) => p.id.includes('at:fixed'));
    assert.equal(fixed.length, 1);
    assert.partialDeepStrictEqual(fixed[0], {
      x: -16.25,
      y: 49,
      z: 0,
      turn: 3,
      support: { mode: 'floating' },
    });
    const UP = new THREE.Vector3(0, 1, 0);
    const loadGlb = (rel: string) => {
      const { doc, bin } = parseGlb(readFileSync(join(directory, rel)));
      return { doc, bin, node: doc.nodes.find((n) => n.mesh === 0)! };
    };
    const hedges = placements.filter((p) =>
      road.archetypes[p.archetype]!.id.startsWith('kit.hedge'),
    );
    const hedgeCells = new Set(hedges.map((p) => [p.x, p.y, p.z].join()));
    const sizes = new Set<number>();
    for (const { x, y, z, turn, archetype } of hedges) {
      const fragments = road.archetypes[archetype]!.fragments!;
      const expected = ['0,1', '1,0', '0,-1', '-1,0'];
      if (hedgeCells.has([x - 1, y, z].join())) expected.pop();
      if (hedgeCells.has([x, y, z - 1].join())) expected.splice(2, 1);
      sizes.add(expected.length);
      for (const { file } of [...fragments.exterior, ...fragments.distant]) {
        const { doc, bin, node } = loadGlb(file.path);
        const { normals } = decodePrimitive(doc, bin, node, 0);
        const sides = [];
        for (let i = 0; i < normals.length; i += 12) {
          const v = new THREE.Vector3()
            .fromArray(normals, i)
            .applyAxisAngle(UP, (turn * Math.PI) / 2);
          if (!v.y) sides.push([Math.round(v.x), Math.round(v.z)].join());
        }
        assert.deepEqual(sides.sort(), expected.sort());
      }
    }
    assert.ok(sizes.has(4) && sizes.has(3));
    for (const id of posts) {
      const kind = road.archetypes.find((k) => k.id === 'kit.' + id)!;
      const { doc, bin, node } = loadGlb(kind.files.find((f) => f.role === 'exterior.glb')!.path);
      const light = kind.lights![0]!;
      const points = kind.targets![light.members[0]!.target]!.faces.flatMap(
        ([, part, start, count]) => {
          const { positions, indices } = decodePrimitive(doc, bin, node, part);
          return Array.from(indices.slice(start, start + count), (i) =>
            new THREE.Vector3().fromArray(positions, i * 3),
          );
        },
      );
      const head = new THREE.Box3().setFromPoints(points).getCenter(new THREE.Vector3());
      const [x, , z] = node.translation!;
      assert.deepEqual(kind.pivot, [x, z]);
      const turns = new Set<number>();
      for (const p of placements) {
        if (road.archetypes[p.archetype] !== kind) continue;
        turns.add(p.turn);
        const place = (v: THREE.Vector3) =>
          v.applyAxisAngle(UP, (p.turn * Math.PI) / 2).add(new THREE.Vector3(p.x, p.y / 2, p.z));
        assert.ok(
          place(head.clone().sub(new THREE.Vector3(x, 0, z))).distanceTo(
            place(new THREE.Vector3(...light.position)),
          ) < 0.01,
        );
      }
      assert.equal(turns.size, 4, id);
    }
  }),
);
type Bed = readonly [palette: string, floor: string, body: string, imports?: string];
const crownWorld = (beds: Readonly<Record<string, Bed>>, ids = Object.keys(beds)) =>
  openWorld({
    'a/kit.ashfox': `ashfox 1 module kit { import "std/world/terrain/landscapes" as land; export terrain flat { base = 8m; relief = 0m; sea = 0m; top = land.meadow; soil = land.earth; soil_depth = 2m; }
      ${ids.map((id) => `export structure ${id} = "./${id}.ashfox" { plinth = 0b; vines = []; }`).join(' ')} }`,
    'a/plants.ashfox': `ashfox 1 module plants { export design Sprout : block { form = boxes;
      surface = leaf_shrub; minecraft = "short_grass"; tags = [foliage]; boxes = [ { from = (4,0,4); to = (12,8,12); } ]; }
      export design Bush : block { form = foliage; surface = leaf_shrub; minecraft = "azalea_leaves"; tags = [foliage]; layer = cutout; }
      export design Lamp : block { form = full; surface = stone_bricks; minecraft = "stone_bricks";
        layer = emissive; emissive = { kind = lantern; intensity = 1; color = (1,1,1); radius = 1m; }; } }`,
    ...Object.fromEntries(
      Object.entries(beds).map(([id, [palette, floor, body, imports = '']]) => [
        `a/${id}.ashfox`,
        `ashfox 1 structure ${id} { import "std/structure/block/solids" as solids;
      import "./plants.ashfox" as plants; ${imports} enclosure = open; size = (20b, 10b, 16b); palette { ${palette} }
      floor grade { at = 0b; height = 3b; room path { kind = courtyard; from = (3b, 0b); size = (3b, 16b); floor = ${floor}; } } ${body} }`,
      ]),
    ),
    'a/w.ashfox': `ashfox 1 world w { import "std/world/surface/paths" as paths; import "./kit.ashfox" as kit; seed = 7; block = 1m;
      eye_above = 40m; travel = (96m, 96m); projection_scale = 1; terrain ground { preset = kit.flat; size = (96m, 96m); }
      zone meadow { on = ground; scale = medium; density = paths.woodland; walk_width = 2;
        walk_surface = paths.country_lane; size = (96b, 96b); at = (0b, 0b); frame = terrain; loops = 0; }
      path lane { in = meadow; rank = local; street = paths.lane; surface = paths.country_lane; }
      ${ids.map((id) => `place ${id} { in = meadow; use = kit.${id}; count = 1; }`).join(' ')} preview start { at = (0m, 30m, 40m); target = (0m, 10m, 0m); } }`,
  });
// #5127: two open tiles share one closed tile; 1022 two-faced lit cells plus a pair fill 2048 slots.
// #5116: mounts of one model under different palette keys keep their own collision.
registerTest(
  withDelivery(async () => {
    const cache = createDiskCache('.', 'memory', { noCache: true });
    const box = (block: string, from: string, to: string) =>
      `box { from = (${from}); to = (${to}); block = ${block}; }`;
    const set = (block: string, ...xs: number[]) =>
      xs.map((x) => box(block, `${x}b, 1b, 7b`, `${x}b, 1b, 7b`)).join('');
    const bed = (first: string, second: string): Bed => [
      'turf = solids.block_grass_block; bush = plants.Bush; sprout = plants.Sprout;',
      'turf',
      box('turf', '0b, 0b, 0b', '19b, 0b, 15b') + set(first, 1, 2, 17) + set(second, 15, 16),
    ];
    const wall = (x: number) => box('lamp', `${x}b, 1b, 0b`, `${x}b, 8b, 15b`);
    const lit = (last: string): Bed => [
      'paving = solids.block_stone_bricks; bush = plants.Bush; lamp = plants.Lamp;',
      'paving',
      box('paving', '0b, 0b, 0b', '19b, 0b, 15b') +
        box('bush', '1b, 1b, 7b', '1b, 1b, 7b') +
        [0, 2, 4, 6, 8, 10, 12].map(wall).join(' ') +
        box('lamp', '14b, 1b, 0b', '14b, 8b, 14b') +
        box('lamp', '14b, 1b, 15b', last),
    ];
    const part = (from: string, to: string) => `box { from = (${from}); to = (${to}); }`;
    const low = part('-0.5b,0b,-0.5b', '0.5b,0.25b,0.5b');
    const post =
      part('-0.125b,0b,-0.125b', '0.125b,2b,0.125b') +
      part('-0.5b,0b,-0.5b', '-0.375b,0.125b,-0.375b') +
      part('0.375b,1.75b,0.375b', '0.5b,2b,0.5b');
    const collisions = `collision bare { mode = exclude; } collision blend { mode = exclude; }
      collision low { mode = proxy; ${low} } collision again { mode = proxy; ${low} }
      collision post { mode = proxy; ${post} }
      collision turned { mode = proxy; ${part('0.25b,0b,-0.5b', '1b,0.25b,-0.25b')} }`;
    // key, cell, then [x, z, top of the solid there] from the middle of the cell floor
    const mounts = [
      ['plain', 2, 3, [0, 0, 0.5], [0, 0.3125, 1.0625]],
      ['bare', 5, 3, [0, 0, 0], [0, 0.3125, 0]],
      ['low', 8, 3, [0, 0, 0.25], [0, 0.3125, 0.25]],
      ['again', 11, 3, [0, 0, 0.25]],
      ['post', 14, 3, [0, 0, 2], [0, 0.3125, 0], [-0.44, -0.44, 0.125]],
      ['turned', 17, 3, [0, 0, 0], [0.375, 0.75, 0.25], [0.75, -0.375, 0]],
      ['plain', 2, 11, [0, 0, 0.5]],
      ['low', 5, 11, [0, 0, 0.25]],
      ['blend', 8, 11, [0, 0, 0]],
    ] as const;
    const seats = 'plain bare low again post'
      .split(' ')
      .map((k) => `${k} = asset(chair, oak_planks);`);
    const palette = `${seats.join(' ')} turned = asset(chair, oak_stairs(facing = east));
      blend = mix(oak_planks, stone_bricks); bush = plants.Bush; turf = solids.block_grass_block;`;
    const cells = mounts.map(([key, x, z]) => `set { at = (${x}b,1b,${z}b); block = ${key}; }`);
    const planting = `${collisions} box { from = (0b,0b,0b); to = (19b,0b,15b); block = turf; }
      set { at = (19b,1b,15b); block = bush; } ${cells.join(' ')}`;
    const planted: Bed = [
      palette,
      'turf',
      planting,
      'import "std/asset/furniture/oak_chair" as chair;',
    ];
    const beds = () =>
      crownWorld({
        a: bed('sprout', 'bush'),
        b: bed('bush', 'sprout'),
        full: lit('14b, 6b, 15b'),
        planter: planted,
      });
    await checkWorld(beds(), { cache });
    const { files } = await worldGenerationFiles(beds(), { jobs: 1 });
    assert.deepEqual((await worldGenerationFiles(beds(), { jobs: 1 })).files, files);
    const read = (path: string) => Buffer.from(files.find((f) => f.path.endsWith(path))!.bytes);
    const { header, tiles } = spec.readRegionalIndex(read(spec.REGIONAL_INDEX_FILE).toString());
    for (const id of ['kit.a', 'kit.b']) {
      const { materials, bricks, packs } = header.archetypes.find((a) => a.id === id)!.voxels!;
      const slices = packs.flatMap(({ file, ranges }) =>
        ranges.map((r) => read(file.path).subarray(r.offset, r.offset + r.length)),
      );
      const [openLayers, closedLayers] = [new Set<unknown>(), new Set<unknown>()];
      for (const { palette } of bricks) {
        const bytes = slices[palette]!;
        let at = 1 + 4 * bytes[0]!;
        const word = () => bytes.readUInt16LE((at += 2) - 2);
        const wide = () => bytes.readUInt32LE((at += 4) - 4);
        const faces = Array.from({ length: word() }, () => [wide(), wide(), wide()] as const);
        for (let state = word(); state > 0; state--) {
          at += 8;
          for (let box = bytes[at++]!; box > 0; box--) {
            at += 6;
            for (let side = 0; side < 6; side++) {
              const slot = word();
              const [material, uv, rule] = faces[slot]!;
              const open = materials[material!]!;
              if (!open.block.includes('Bush')) {
                assert.equal(rule, 0);
                continue;
              }
              const [closedMaterial, closedUv, closedRule] = faces[slot + 1]!;
              const closed = materials[closedMaterial!]!;
              assert.deepEqual([closed.block, closed.surface], [open.block, open.surface]);
              assert.deepEqual([rule, closedUv, closedRule], [1, uv, 0]);
              openLayers.add(open.layer);
              closedLayers.add(closed.layer);
            }
          }
        }
      }
      assert.deepEqual([openLayers.size, closedLayers.size], [2, 1]);
    }
    const over = crownWorld({ full: lit('14b, 7b, 15b') });
    const refused = /kit\.full brick 0,0,0 exceeds .* 2050 faces/;
    await assert.rejects(checkWorld(over, { cache }), refused);
    await assert.rejects(worldGenerationFiles(over, { jobs: 1 }), refused);
    const paths = files.map((f) => f.path);
    checkWorldFiles(paths, read);
    const index = paths.find((path) => path.endsWith(spec.REGIONAL_INDEX_FILE))!;
    const planter = header.archetypes.findIndex(({ id }) => id === 'kit.planter');
    const { originY, blocks } = header.archetypes[planter]!.voxels!;
    const placed = [...tiles.values()]
      .flatMap(({ level, pack, sections: { placements: at } }) => {
        if (level || !at) return [];
        const rows = read(posix.join(posix.dirname(index), pack.path));
        return JSON.parse(rows.subarray(at.offset, at.offset + at.length).toString());
      })
      .find((p: spec.RegionalPlacement) => p.archetype === planter)!;
    const region = [placed.x, placed.z].map((n) => Math.floor(n / header.tileBlocks));
    const open = async () => {
      const web = await openVoxelWorld('current.json', 'w', loadVoxelModule(), {
        fetchFn: async (url) => new Response(read(String(url))),
      });
      assert.equal(await web.pinSet().keep_loaded([region as [number, number]]), 'ready');
      return web;
    };
    const at = (x: number, z: number, up: number): [number, number, number] => {
      let [u, v] = [x - 0.5, z - 0.5]; // the anchor is the middle of the first cell
      for (let turn = 0; turn < placed.turn; turn++) [u, v] = [-v, u];
      return [placed.x + u, placed.y / 2 + originY! + 1 + up, placed.z + v];
    };
    // The movement sweep of the installed server, straight down from above each sample.
    type Web = Awaited<ReturnType<typeof open>>;
    const top = ({ runtime }: Web, x: number, z: number) =>
      runtime.trace(at(x, z, 2.5), undefined, [0, -2.5, 0], 1)
        ? +(2.5 - runtime.output[4]! * 2.5).toFixed(4)
        : 0;
    const tops = (web: Web) =>
      mounts.flatMap(([, x, z, ...samples]) =>
        samples.map(([dx, dz]) => top(web, x + 0.5 + dx, z + 0.5 + dz)),
      );
    const web = await open();
    const reloaded = await open();
    const solid = mounts.flatMap(([, , , ...samples]) => samples.map((s) => s[2]));
    assert.deepEqual(tops(web), solid);
    const variants = header.archetypes.filter((a) => a.proxy);
    assert.deepEqual([variants.length, blocks!.length], [4, 5]);
    const chair = header.archetypes.find(({ id }) => id === 'oak_chair')!;
    assert.equal(new Set([...variants, chair].map((a) => JSON.stringify(a.files))).size, 1);
    // A placed variant stays itself through an edit and a saved reload.
    const picked = web.operations.pick(at(8.5, 3.5, 1), [0, -1, 0])!;
    const [x, y, z] = picked.cell;
    const edit = [{ ...picked, cell: [x, y + 2, z] as const }];
    assert.ok(!('failure' in web.operations.submit(web.spatial.revision, edit)));
    assert.equal(top(web, 8.5, 3.5), 2.25);
    const saved = web.operations.save();
    assert.ok(!('failure' in reloaded.operations.submit(reloaded.spatial.revision, saved)));
    assert.deepEqual(tops(reloaded), tops(web));
    web.dispose();
    reloaded.dispose();
  }),
);
