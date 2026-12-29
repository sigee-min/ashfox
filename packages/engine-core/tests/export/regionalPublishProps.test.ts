import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { checkWorldFiles } from '../../../asset-build/src/bundle/regional/files';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import {
  regionalBlockModels,
  regionalModel,
} from '../../../asset-build/src/node/regionalArchetype';
import { worldContent } from '../../../library/sdk/content/worldLife';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as compiler from '../../src/exports/regional';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import { decodePrimitive, parseGlb } from '../support/glb';
import { registerTest } from '../support/pending';
import {
  access,
  built,
  COMPACT,
  COMPACT_KIT,
  deliveryWorld,
  placementsOf,
  propCache,
} from '../support/regionaldelivery';
import { withDelivery } from '../support/regionalfaces';
import { regionalSource } from '../support/regionalworld';

registerTest(
  withDelivery(async (root) => {
    const { input, world } = deliveryWorld(COMPACT, COMPACT_KIT);
    const first = await publishRegional(root, delivery.writeRegional(world));
    // The order in which a structure names its models does not reach the index.
    const turned = {
      structure: { ...built, props: [...built.props].reverse() },
    };
    const reversed = delivery.writeRegional({
      ...world,
      archetypeOf: async (id) => (id === 'kit.hall' ? turned : world.archetypeOf(id)),
    });
    assert.equal((await publishRegional(root, reversed)).generation, first.generation);
    // Stated block settings reach the ground array, which the header names before any tile.
    const groundOf = async (blocks: typeof DEFAULT_ASHFOX_SETTINGS.blocks) => {
      const outputs = delivery.writeRegional({
        ...world,
        input: { ...input, blocks },
      });
      for await (const { kind, bytes } of outputs)
        if (kind === 'index') return JSON.parse(new TextDecoder().decode(bytes)).arrays.terrain;
    };
    const few = { ...DEFAULT_ASHFOX_SETTINGS.blocks, maxColors: 3 };
    const index = readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8');
    const { terrain } = spec.readRegionalIndex(index).header.arrays;
    assert.notDeepEqual((await groundOf(few)).base, terrain.base);

    // Street publication: archive covered window panes, barrel block model, hedges, and street lamps.
    const cache = propCache;
    const arm = access.read(virtualLibraryLogicalPath('std/asset/street/arm_post'))!;
    const directions = ['north', 'east', 'south', 'west'];
    const posts = [...directions, 'modern_streetlight', 'wall_lantern'];
    const lampFiles = Object.fromEntries(
      posts.map((id) => [
        'a/' + id + '.ashfox',
        directions.includes(id)
          ? arm.replace('forward = north;', 'forward = ' + id + ';')
          : access.read(virtualLibraryLogicalPath('std/asset/street/' + id))!,
      ]),
    );
    const pack = COMPACT_KIT.replace(
      'export prop post = "./post.ashfox";',
      'export prop hedge = "std/asset/nature/hedge"; ' +
        posts.map((id) => `export prop ${id} = "./${id}.ashfox";`).join(' '),
    );
    const street = COMPACT.replace(
      /populate lamps[^}]+}/,
      'populate hedge { along = main; use = k.hedge; spacing = 1b; } ' +
        posts.map((id) => `populate ${id} { in = core; use = k.${id}; count = 32; }`).join(' '),
    );
    const streetWorld = compiler.openRegionalWorld(
      regionalSource({
        'a/kit.ashfox': pack.replace(
          'module kit {',
          'module kit { import "std/asset/furniture/barrel" as barrel;',
        ),
        'a/w.ashfox': street,
        'a/kiln.ashfox': readFileSync(
          join(__dirname, '../../../../docs/showcase/assets/structures/cliff_archive.ashfox'),
          'utf8',
        )
          .replace('../module/quay/', './')
          .replace('solids.block_bookshelf', 'solids.block_barrel'),
        'a/quay.ashfox': access.read('a/quay/quay.ashfox')!,
        ...lampFiles,
      }),
      worldContent(),
    );
    const town = streetWorld.layOut();
    const { directory } = await publishRegional(
      join(root, 'street'),
      compiler.writeRegional({
        ...world,
        ...town,
        placeable: [virtualLibraryLogicalPath('std/asset/furniture/barrel')],
        ...regionalBlockModels(streetWorld, town.modelAt, (_, model) =>
          regionalModel(cache, model, false),
        ),
        archetypeOf: (id) => regionalModel(cache, town.objectOf(id).object, false),
      }),
    );
    const { header: road, tiles: roadTiles } = spec.readRegionalIndex(
      readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8'),
    );
    const archive = road.archetypes.find(({ id }) => id === 'kit.hall')!;
    assert.ok(archive.voxels!.materials.some(({ block }) => block === 'structure:barrel'));
    assert.equal(road.archetypes.filter(({ id }) => id === 'barrel').length, 1);
    const streetRoot = join(root, 'street');
    const names = readdirSync(streetRoot, {
      recursive: true,
      encoding: 'utf8',
    }).filter((name) => statSync(join(streetRoot, name)).isFile());
    const read = (name: string) => readFileSync(join(streetRoot, name));
    checkWorldFiles(names, read);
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
      tile.level ? [] : placementsOf(directory, tile),
    );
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
        const { doc, bin } = parseGlb(readFileSync(join(directory, file.path)));
        const { normals } = decodePrimitive(
          doc,
          bin,
          doc.nodes.find((n) => n.mesh === 0)!,
          0,
        );
        const sides = [];
        for (let i = 0; i < normals.length; i += 12) {
          const v = new THREE.Vector3()
            .fromArray(normals, i)
            .applyAxisAngle(new THREE.Vector3(0, 1, 0), (turn * Math.PI) / 2);
          if (!v.y) sides.push([Math.round(v.x), Math.round(v.z)].join());
        }
        assert.deepEqual(sides.sort(), expected.sort());
      }
    }
    assert.ok(sizes.has(4) && sizes.has(3));
    for (const id of posts) {
      const kind = road.archetypes.find((k) => k.id === 'kit.' + id)!;
      const { doc, bin } = parseGlb(
        readFileSync(join(directory, kind.files.find((f) => f.role === 'exterior.glb')!.path)),
      );
      const node = doc.nodes.find((n) => n.mesh === 0)!;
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
          v
            .applyAxisAngle(new THREE.Vector3(0, 1, 0), (p.turn * Math.PI) / 2)
            .add(new THREE.Vector3(p.x, p.y / 2, p.z));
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
