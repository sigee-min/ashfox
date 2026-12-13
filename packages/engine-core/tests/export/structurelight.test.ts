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
    COLOR_0: '75053b733b1bd9f592335956dd75cb6611d1e0bb9ee3775f3d293e35be810c95',
    NORMAL: '7943112b8b05843f81bec9af603b46421d6ea862b9326b6062034b94eac54940',
    POSITION: 'd54d54299f28bdd19aef3bb4b951eb9af17ad87cd4edd0b556fdddbbfcc4b6e4',
    TANGENT: 'fe5de041cbed90069ba7a7e1711df0c162b47aee85b987b3d01e0bb056e71ca3',
    TEXCOORD_0: 'f6beaa62317df2a88f700500013205338318ddffa648fb7e348b8254ae5f2804',
    indices: '081cd67429cc7608469122807e8c83a455298248f6f6691e0663abe790320fff',
  },
  kiln_hall: {
    COLOR_0: '0f627ddf3f6366614008c0b7c6af4a41ba54a5ae0f8bbcc9fa7e7e305511585d',
    NORMAL: '1aa091df287fd30efd60fe64daaee0b7bcf696b983c6b0d7bd742eaa1385cd5a',
    POSITION: 'b419b02a83ed1da8afc70d519e2d4fc60bebc07a7d241e7869633de168570f04',
    TANGENT: '1616e56b3fe2342ca7bfb8236720f45e435cef00ebfc2916d98f6a492162f4e1',
    TEXCOORD_0: 'a6a408d1e8dc0e46034d67f5c4bb91bddd1a697abd8bc6f1f5702f67603c99c5',
    indices: 'a32df886635648af69a8ba42490f87591f4e2e6c115b7b45caffac58f08958e5',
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
