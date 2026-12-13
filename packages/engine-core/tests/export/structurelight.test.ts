import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  WORLD_LIGHT_BAKE,
  WORLD_LIGHT_BAKE_ATTRIBUTE,
} from '../../../../packages/library/sdk/spec/worldManifest';
import type { StructureProduct } from '../../src/compiler/structure/contract';
import { prepareStructureLightBake } from '../../src/compiler/structure/mesh/lightBake';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
} from '../../src/index';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { parseGlb, readAccessorBytes } from '../program/blockglb';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { validator } from '../support/structurelod';

const compile = (source: string): StructureProduct => {
  const path = 'test.ashfox';
  return compileStructureUnits(
    path,
    new Map([[path, parseStructureSource(source, path)]]),
    {},
    (owner) => owner,
  );
};

type Point = readonly [number, number, number];

const facingAt = (product: StructureProduct, point: Point, facing: Point) => {
  const offset = structureFrameOffset(product.grid);
  return { positions: point.map((v, i) => v + offset[i]!), normals: facing };
};

const roomSource = (open?: boolean): string => `ashfox 1
structure closed_tavern {
  size = (13b, 7b, 9b);
  origin_y = -1b;
  palette {
    wall = "minecraft:stone_bricks";
    lamp = "minecraft:lantern[hanging=false]";
    ${
      open === undefined
        ? ''
        : `
    door_lower = "minecraft:oak_door[facing=east,half=lower,hinge=left,open=${open}]";
    door_upper = "minecraft:oak_door[facing=east,half=upper,hinge=left,open=${open}]";
    `
    }
  }
  box { from = (1b, 1b, 1b); to = (11b, 5b, 7b); block = wall; }
  carve { from = (2b, 2b, 2b); to = (5b, 4b, 6b); }
  carve { from = (7b, 2b, 2b); to = (10b, 4b, 6b); }
  set { at = (3b, 2b, 4b); block = lamp; }
  ${
    open === undefined
      ? ''
      : `
  set { at = (6b, 2b, 4b); block = door_lower; }
  set { at = (6b, 3b, 4b); block = door_upper; }
  `
  }
}
`;

const COURT = `ashfox 1
structure courtyard {
  size = (11b, 8b, 11b);
  palette { floor = "minecraft:quartz_block"; wall = "minecraft:stone_bricks"; }
  box { from = (2b, 1b, 2b); to = (8b, 4b, 8b); block = wall; }
  carve { from = (3b, 2b, 3b); to = (7b, 3b, 7b); }
  box { from = (1b, 4b, 1b); to = (9b, 4b, 9b); block = floor; }
  box { from = (4b, 6b, 4b); to = (6b, 6b, 6b); block = wall; }
}
`;

const assertRoomOcclusion = (): void => {
  const room = compile(roomSource());
  const sample = prepareStructureLightBake(room);
  const lit = facingAt(room, [4.5, 3, 4.5], [0, 1, 0]);
  const sealed = facingAt(room, [8.5, 3, 4.5], [0, 1, 0]);
  const exterior = facingAt(room, [3.5, 7, 4.5], [0, 1, 0]);
  const top = WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions;
  assert.equal(sample(lit)[3], top - WORLD_LIGHT_BAKE.blockLightSubdivisions);
  assert.equal(sample(sealed)[3], 0, 'a wall separates two sealed rooms');
  assert.equal(sample(exterior)[3], 0, 'the tavern ceiling stops block light');
  const descriptorOnly = {
    ...room,
    playableMeta: {
      ...room.playableMeta,
      lights: [
        {
          id: 'movable_lamp',
          kind: 'lantern' as const,
          color: '#ffd080',
          intensity: 1,
          radius: 7,
          position: [-2, 2.5, 0] as const,
        },
      ],
    },
  };
  const moved = prepareStructureLightBake(descriptorOnly);
  assert.equal(moved(lit)[3], top, 'playable light locations are read in the centred output frame');
};

const assertDoorOcclusion = (): void => {
  const closed = compile(roomSource(false));
  const open = compile(roomSource(true));
  const adjacent = (room: StructureProduct) => facingAt(room, [8.5, 3, 4.5], [0, 1, 0]);
  assert.equal(
    prepareStructureLightBake(closed)(adjacent(closed))[3],
    0,
    'a closed door blocks light',
  );
  assert.ok(prepareStructureLightBake(open)(adjacent(open))[3]! > 0, 'an open door passes light');
};

const assertBounceOcclusion = (): void => {
  const court = compile(COURT);
  const sample = prepareStructureLightBake(court);
  const eave = sample(facingAt(court, [5.5, 6, 5.5], [0, -1, 0]));
  const cellar = sample(facingAt(court, [5.5, 4, 5.5], [0, -1, 0]));
  assert.ok(
    eave.slice(0, 3).every((v) => v > 0),
    'the quartz courtyard lights the eave',
  );
  assert.deepEqual(cellar, [0, 0, 0, 0], 'the sealed cellar receives no sky bounce');
};

const baselines: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  cliff_archive: {
    COLOR_0: '62b2b9846283f00b319b77f414dd213092be12fa643610417f0a26ab3fed004d',
    NORMAL: '5cec8435e2b829f996c89bc547d923a058146a2485622a0f116c11b456e80e99',
    POSITION: 'dc9ffeb1e4c63f4fb423c26371573fdf46f8f22be74acd01598800e90a0cde10',
    TANGENT: '65f370c1cb7fd1cb55295e22f1f20b978c267d4eb3ffe1434cf51a60446a0fec',
    TEXCOORD_0: '73451b160a9b5d5f144239ac94b87997aff0d50630846accebed9d6fec9419e9',
    indices: '234a4048f9004ba58644ee78ab1d3566c63d623b5ffd377c751ae53ec9902728',
  },
  kiln_hall: {
    COLOR_0: 'cecdddf27f1b695a6934365ef0e2a99d556897059c8cc50850f43c68f56fadd3',
    NORMAL: '34a65b5c66760cdb2f91aca923ba700fa76485090ad464d98bcdeb4b384a4a60',
    POSITION: 'b98b40edf1c3b4d544fbbfe828b0c8b0ceeabaf185d6062ebc2b6ed5c4de953b',
    TANGENT: 'c0ae65c71a72599269f54ed822fd7954f93efcdb2864b86eecd108f8df2b3dd4',
    TEXCOORD_0: '76867262909f00743adecf05a4096c55429e91e96e5637e55a22d2286d0340ac',
    indices: '721a780803683793172b5e76d45531ea5e800f2735371e5056ccba265dbd176c',
  },
};
const streamDigests = (bytes: Uint8Array): Record<string, string> => {
  const { doc, bin } = parseGlb(bytes);
  const hashes = new Map<string, ReturnType<typeof createHash>>();
  for (const [meshIndex, mesh] of doc.meshes.entries()) {
    for (const [primitiveIndex, p] of mesh.primitives.entries()) {
      for (const [key, id] of Object.entries({ ...p.attributes, indices: p.indices })) {
        if (key === WORLD_LIGHT_BAKE_ATTRIBUTE || id === undefined) continue;
        const hash = hashes.get(key) ?? createHash('sha256');
        hash.update(JSON.stringify([meshIndex, primitiveIndex, doc.accessors[id]!.count]));
        hash.update(readAccessorBytes(doc, bin, id));
        hashes.set(key, hash);
      }
    }
  }
  return Object.fromEntries([...hashes].map(([key, hash]) => [key, hash.digest('hex')]));
};

const assertBakedStreams = (bytes: Uint8Array, product: StructureProduct): void => {
  const { doc, bin } = parseGlb(bytes);
  let litMeshes = 0;
  for (const mesh of doc.meshes) {
    const streams = mesh.primitives.flatMap((p) => {
      const index = p.attributes[WORLD_LIGHT_BAKE_ATTRIBUTE];
      if (index === undefined) return [];
      const acc = doc.accessors[index]!;
      assert.equal(acc.count, doc.accessors[p.attributes.POSITION!]!.count);
      assert.equal(acc.type, 'VEC4');
      assert.equal(acc.componentType, 5121);
      assert.equal(acc.normalized, true);
      return [readAccessorBytes(doc, bin, index)];
    });
    if (streams.length > 0) litMeshes += 1;
  }
  assert.ok(litMeshes >= (product.grid.interiors?.length ? 4 : 3), 'all mesh tiers carry light');
};

const assertInteriorSeeds = (product: StructureProduct): void => {
  const hearth = product.grid.interiors
    ?.flatMap((room) => room.ir.boxes)
    .find((box) => box.tile_id === 'hearth_ember' && box.layer === 'emissive');
  assert.ok(hearth, 'kiln hall includes an emissive hearth box');
  const [x, y, z] = hearth.from_16.map((lo, i) => (lo + hearth.to_16[i]!) / 32);
  const bake = prepareStructureLightBake({
    ...product,
    playableMeta: { ...product.playableMeta, lights: [] },
  });
  const sample = bake(facingAt(product, [x!, y!, z!], [0, 1, 0]));
  assert.ok(
    sample[3]! > 0,
    'emissive interior geometry seeds the bake without a playable descriptor',
  );
};

const run = async (): Promise<void> => {
  assertRoomOcclusion();
  assertDoorOcclusion();
  assertBounceOcclusion();
  // Pin the vertex and index ordering even when this is the first test in a worker.
  await waitForMeshoptEncoder();
  const entries = Object.keys(baselines);
  const showcase = sliceShowcaseWorkspaceCached({ structures: entries });
  for (const name of entries) {
    const entry = showcase.products.find(
      (p) => p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(entry?.kind === 'structure');
    const { structure } = entry;
    if (name === 'kiln_hall') assertInteriorSeeds(structure);
    const bytes = buildStructureGlbBytes(structure);
    assert.equal(Buffer.compare(bytes, buildStructureGlbBytes(structure)), 0);
    assertBakedStreams(bytes, structure);
    assert.deepEqual(streamDigests(bytes), baselines[name], name);
    const report = await validator.validateBytes(bytes);
    assert.equal(
      report.issues.numErrors + report.issues.numWarnings,
      0,
      JSON.stringify(report.issues.messages),
    );
  }
};

globalThis.__ashfoxEngineTestPromises?.push(run());
