import { testStructureCatalog } from '../support/look';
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
    testStructureCatalog,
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
// LOD2 bakes mean bark albedo into COLOR_0 for spruce and dark oak.
// Against 72a8103da the shell combines opaque and emitting vertices
// (44844 + 144 and 19680 + 124). Separate furniture adds 1148 and 772
// vertices plus 112 shared shelf vertices in the archive, before the LODs.
const baselines: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  cliff_archive: {
    COLOR_0: '0ca0783b05823ef7467c4685082ba8019c3de0f925d808c9d3c8598ed7aec2f1',
    NORMAL: 'caa9803f93f2e8f61fb4e48334b06de4cbb40917bd237d832c3c5abfe4005316',
    POSITION: '24c954bc70a55f0aece7319203390b3fcfdb915f2ead0764d83bd6f1c6090bcd',
    TANGENT: '092f3a8023d489e033d516717a90741d8b859a69bb81bdda33f8c9180f010a11',
    TEXCOORD_0: 'e3a145e2ab32f29ce967e190c0d86b1912304a626818fb442254ed2c1f8603f0',
    _POM_BOUNDS: '35c1d853235c26105d6762801d4c5f7eb542251034c968ace92734f3d67e309b',
    _SKY_EDGE: '1a68d1c4cb11fc5f9380d073ebdd9cd583ed5d0162f46f62a9f0a5594ede1b8f',
    indices: '749c21786bca0721f91eff5427f5f7f7edb24f57795bb5b1cb705a87e2fb218d',
  },
  kiln_hall: {
    COLOR_0: 'f44cddbaa2f916994a47331f6ad2350eb31f3bfd175d3982a63dde9b3c1ba58d',
    NORMAL: 'e5bb63005f5acf75d8c11429a8fe65cbab8219239ffda171268408954dbe43bf',
    POSITION: 'bbe09e7d071905d43d5fcd9a6820aa09fd145266645f44be5d01fe86ec41d139',
    TANGENT: '438976c5887675a864da82e10aba2fd508708fd5be1b5fe059b4f150face2e70',
    TEXCOORD_0: '4802a43c988f75ea0523a4e3466e6ef648c1753092d12f583bdce4d4b01c3eff',
    _POM_BOUNDS: 'eb17598bafc9ff2ab992efd111d9f91e6ea815fdbe9a8e406fddbf3fdc455ee8',
    _SKY_EDGE: 'c9b3a9b05231584543c5b7a43cd2817b83bfc06072d7987a3d8bcf5ebec098fa',
    indices: '68c4e1d909bc390fcc8c1fa47b568ea19addb3def7ac679fa3f785ed679234f6',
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
  const room = product.grid.interiors![0]!;
  const glow = room.anchors?.find((a) => a.id === 'gallery:kiln:glow');
  assert.ok(glow && glow.schema === 'std.toggle_light');
  assert.deepEqual(glow.position, [3.5, 1 + 7 / 16, 8]);
  const light = product.playableMeta.lights.find((l) => l.id === glow.id);
  assert.ok(light && light.kind === 'hearth');
  const face = facingAt(product, glow.position, [0, 1, 0]);
  const grid = { ...product.grid, interiors: [] };
  const sampleWith = (lights: typeof product.playableMeta.lights) =>
    prepareStructureLightBake({
      ...product,
      grid,
      playableMeta: { ...product.playableMeta, lights },
    })(face)[3]!;
  assert.ok(sampleWith([light]) > sampleWith([]), 'fireplace anchor seeds the block light');
  // Preserve the geometry-only case independently of the model. These are
  // the bounds of kiln:embers:14 from kiln_hall at 72a8103da.
  const hearth = {
    id: 'kiln:embers:14',
    from_16: [52.4, 19.2, 117.2],
    to_16: [58, 21, 138.8],
    tile_id: 'hearth_ember',
    layer: 'emissive',
    color_tint: '#ff5a14',
    semantic_tag: 'prop:embers',
    collides: false,
    contactShade: false,
    lightSource: true,
  } as const;
  const [x, y, z] = hearth.from_16.map((lo, i) => (lo + hearth.to_16[i]!) / 32);
  const bake = prepareStructureLightBake({
    ...product,
    grid: { ...grid, interiors: [{ ...room, ir: { ...room.ir, boxes: [hearth] } }] },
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
      assert.deepEqual(
        rooms.map((r) => r.input.bounds_to[1]),
        [6, 10],
      );
      for (const { input, custom_mounts } of rooms) {
        const mounts = custom_mounts.filter((m) => m.mount_on === 'ceiling');
        assert.equal(mounts.length, 1);
        const tops = mounts[0]!.colliders!.map((c) => c.to[1]);
        assert.equal(Math.max(...tops), input.bounds_to[1]);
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
import { FACE_BASIS, sampleSkyVisibilitySmooth } from '../../src/compiler/structure/mesh/lighting';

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
  assert.equal(grid.states[grid.voxels[4]!]?.block, 'cobblestone');
  const { uAxis, vAxis } = FACE_BASIS.south;
  const ao = faceAo4(grid, grid.states.map(describeBlockState), 1, 0, 2, uAxis, vAxis, 3);
  const sky = sampleSkyVisibilitySmooth(lighting, 1.5, 0.5, 2.5);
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
