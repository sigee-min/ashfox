import { testSurfaces } from '../support/look';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  WORLD_LIGHT_BAKE,
  WORLD_LIGHT_ST_ATTRIBUTE,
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
    testSurfaces,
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

// Complete vertex and index order after the surface-aware weld.
const baselines: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  cliff_archive: {
    COLOR_0: '9285b02adb1f0f1c94fd572117917c10ddebca8dfbb20f9c0abafe8466354e5d',
    NORMAL: 'f5fe83ae01971dcb3eb79e3cc9d70d8952f36100ee9fea6acf76f7da71f12357',
    POSITION: '7b0233baae13baa996e0c45ba87a887d7d578c2c648ee5ade75af87b23191d7b',
    TANGENT: 'c9c042a240dc4047b8dc2e90bf2020d62336349f40e6f31fe54f954fd128fc9f',
    TEXCOORD_0: '01f5438188424fee1c2636592562201088629131953c9eb386bd419d12fe8bd4',
    _POM_BOUNDS: '3d4eebd2aac645ea22ac913bebd4011b129dbd0b51549d69057601c51392aaeb',
    _SKY_EDGE: '76b2e4ea900df3a71f4668fc39e3f58662b69fba91e3e142cb96bc384da3f261',
    indices: '20654e56fac5b1f0a5c9b7b841e143bf7ade9e55be87e70bc5b1dfa4c5d65c56',
  },
  kiln_hall: {
    COLOR_0: '61eb057d422e04c399ef1b9bb87cf1dedb3d0f9fbcdf4c83295b4bf2d97da4a0',
    NORMAL: '8bd95bf1cce8ea6ee7979de9f648336c2ad6d66494edcbb47a48889ab628e195',
    POSITION: 'a5765c940fc66173348fd790829da0e4ebe425b78af037892b1840180c71ddfa',
    TANGENT: 'a1dd7a08af9076ad153ec8fa97ee2126b159e95f194f6a247ca3a88d42a96d21',
    TEXCOORD_0: '7f22e785875af8d73acd65d81b223a546d5701c2226b5467d6d08253fb3dc837',
    _POM_BOUNDS: 'fa2af14547e30ede1690e4214cb711c5fa98ff704e9138a4849ed1aa64dadadb',
    _SKY_EDGE: 'd1345a0b4dfb39a5c7728ce011ca6e897ea681ee79eb613f667364eeaa430e53',
    indices: 'ac105c4b55c709e0c0fc9969fe395259face70603804e9002066cce646a8f36c',
  },
};
// Node 24, Meshopt ready, origin/main 1d872f667 with all LODs.
const baseBytes: Readonly<Record<string, number>> = {
  carousel_pavilion: 4350788,
  cliff_archive: 6217348,
  hillside_greenhouse: 4702492,
  kiln_hall: 5559044,
  tidal_observatory: 5026268,
};
const streamDigests = (bytes: Uint8Array): Record<string, string> => {
  const { doc, bin } = parseGlb(bytes);
  const hashes = new Map<string, ReturnType<typeof createHash>>();
  for (const [meshIndex, mesh] of doc.meshes.entries()) {
    for (const [primitiveIndex, p] of mesh.primitives.entries()) {
      for (const [key, id] of Object.entries({ ...p.attributes, indices: p.indices })) {
        if (key === WORLD_LIGHT_ST_ATTRIBUTE || id === undefined) continue;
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
      const index = p.attributes[WORLD_LIGHT_ST_ATTRIBUTE];
      if (index === undefined) return [];
      const acc = doc.accessors[index]!;
      assert.equal(acc.count, doc.accessors[p.attributes.POSITION!]!.count);
      assert.equal(acc.type, 'VEC4');
      assert.equal(acc.componentType, 5121);
      assert.equal(acc.normalized, undefined);
      const sky = p.attributes._SKY_EDGE;
      if (sky !== undefined) {
        assert.ok(readAccessorBytes(doc, bin, index).some((x, i) => i % 4 >= 2 && x > 0));
        assert.equal(doc.accessors[sky]!.normalized, true);
        assert.ok(readAccessorBytes(doc, bin, sky).every((x, i) => i % 4 !== 3 || x < 16));
      }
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
  weatherColors();
  const entries = Object.keys(baseBytes);
  const showcase = sliceShowcaseWorkspaceCached({ structures: entries });
  for (const name of entries) {
    const entry = showcase.products.find(
      (p) => p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(entry?.kind === 'structure');
    const { structure } = entry;
    // The short pendant in the archive used to extend through the ceiling.
    if (name === 'cliff_archive') {
      const rooms = structure.grid.interiors!;
      assert.equal(rooms.length, 2);
      for (const { input, ir } of rooms) {
        const canopy = ir.boxes.find((box) => box.id.includes(':canopy:'));
        assert.equal(canopy?.to_16[1], input.bounds_to[1] * 16);
      }
    }
    if (name === 'kiln_hall') assertInteriorSeeds(structure);
    const bytes = buildStructureGlbBytes(structure);
    assert.equal(Buffer.compare(bytes, buildStructureGlbBytes(structure)), 0);
    assertBakedStreams(bytes, structure);
    assert.ok(bytes.length <= baseBytes[name]! * 1.08, name + ' grew to ' + bytes.length);
    if (baselines[name]) assert.deepEqual(streamDigests(bytes), baselines[name], name);
    const report = await validator.validateBytes(bytes);
    assert.equal(
      report.issues.numErrors + report.issues.numWarnings,
      0,
      JSON.stringify(report.issues.messages),
    );
  }
};

globalThis.__ashfoxEngineTestPromises?.push(run());

import { faceAo4 } from '../../src/compiler/structure/weather/vertexWeather';
import { FACE_BASIS, sampleSkyVisibility } from '../../src/compiler/structure/mesh/lighting';
import { VOXEL_AO_CURVE } from '../../src/math/voxelAo';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { readAccessor } from '../program/blockglb';
function weatherColors() {
  const product = compile(`ashfox 1
structure weathered {
size=(3b,3b,3b);
palette {base="minecraft:stone"; moss="minecraft:cobblestone";}
set {at=(1b,0b,1b);block=base;}
set {at=(0b,0b,2b);block=base;}
weathering {ground_moss {target=base; into=moss; height=0b; rate=100%;}}
}`);
  const { grid, lighting } = product;
  assert.equal(grid.states[grid.voxels[4]!], 'minecraft:cobblestone');
  const { uAxis, vAxis } = FACE_BASIS.south;
  const ao = faceAo4(grid, grid.states.map(describeBlockState), 1, 0, 2, uAxis, vAxis, 3);
  const sky = sampleSkyVisibility(lighting, 1, 0, 2);
  const expected = [12, 8, 4, 0]
    .map((shift) => Math.round(255 * sky * VOXEL_AO_CURVE[(ao >> shift) & 3]!))
    .sort();
  const { doc, bin } = parseGlb(buildStructureGlbBytes(product, { includeLods: false }));
  const node = doc.nodes.find((n) => n.mesh !== undefined)!;
  const attrs = doc.meshes[node.mesh!]!.primitives[0]!.attributes;
  const pos = readAccessor(doc, bin, attrs.POSITION!),
    norm = readAccessor(doc, bin, attrs.NORMAL!);
  const colors = readAccessorBytes(doc, bin, attrs.COLOR_0!);
  const stride = colors.length / (pos.length / 3);
  const actual = [];
  for (let i = 0; i < pos.length / 3; i++) {
    const z = pos[i * 3 + 2]! * node.scale![2]! + node.translation![2]!;
    if (norm[i * 3 + 2]! < 0.99 || Math.abs(z - 0.5) > 0.001) continue;
    const c = colors[stride * i]!;
    assert.equal(colors[stride * i + 1], c);
    assert.equal(colors[stride * i + 2], c);
    actual.push(c);
  }
  assert.deepEqual(actual.sort(), expected);
}

import * as THREE from 'three';
import { bindWorldRootPom } from '../../../library/sdk/three/adapters/v185';
import { POM_BOUNDS_ATTRIBUTE } from '../../../library/sdk/spec/surface';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';
function checkAtlasShader() {
  const product = compile(COURT);
  const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ map, roughnessMap: map }),
  );
  const geometry = mesh.geometry;
  geometry.setAttribute(
    POM_BOUNDS_ATTRIBUTE.toLowerCase(),
    new THREE.Uint16BufferAttribute(
      new Uint16Array(geometry.getAttribute('position').count * 4),
      4,
      true,
    ),
  );
  const meta = buildStructureGltf(product, { includeLods: false }).compiled.document.materials![0]!
    .extras!;
  mesh.material.userData = { ...meta };
  bindWorldRootPom(mesh, mesh, { quality: 'high' });
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  mesh.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  assert.ok(shader.uniforms.uAshfoxSurfaceLayers);
  assert.ok(shader.uniforms.uAshfoxRects);
  assert.match(shader.fragmentShader, /ashfoxTerrainPomUv\(ashfoxStochUv/);
  assert.match(shader.fragmentShader, /ashfoxWeatherResponse\(edgeDist/);
  assert.ok(mesh.geometry.hasAttribute('ashfoxAtlasLayer'));
  mesh.geometry.dispose();
  mesh.material.map!.dispose();
  mesh.material.dispose();
}

checkAtlasShader();
