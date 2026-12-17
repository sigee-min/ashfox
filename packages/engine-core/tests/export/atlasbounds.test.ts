import assert from 'node:assert/strict';
import * as THREE from 'three';
import { WORLD_LIGHT_ST_ATTRIBUTE } from '../../../library/sdk/spec/worldManifest';
import { WORLD_WATER_TUNING } from '../../../library/sdk/spec/water';
import {
  bindWorldRootPom,
  createAshfoxWorldAtmosphere,
} from '../../../library/sdk/three/adapters/v185';
import { POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../../library/sdk/spec/surface';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { appendQuadBounds, propFaceBounds } from '../../src/compiler/structure/mesh/faceBounds';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { buildGlb } from '../../src/export/targets/gltf/mesh/glb';
import {
  decodeMeshoptGltfView,
  waitForMeshoptEncoder,
} from '../../src/export/targets/gltf/mesh/meshopt';
import { weldPrimitiveGeometry } from '../../src/export/targets/gltf/mesh/weld';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';
import type { TextureAsset } from '../../src/model/texture';
import { publishReadonly } from '../../src/readonlyBuffer';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';

const quad = [0, 1, 2, 0, 2, 3];
const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
const uvs = [1, 0.125, 1, 0.875, 0.25, 0.875, 0.25, 0.125];
const repeat = (rect: number[]) => [...rect, ...rect, ...rect, ...rect];
const bounds = repeat([0.25, 0.125, 1, 0.875]);
assert.deepEqual(propFaceBounds(uvs, quad), bounds);
const two: number[] = [];
appendQuadBounds(two, [...uvs, 0, 0, 0, 1, 1, 1, 1, 0]);
assert.deepEqual(two, [...bounds, ...repeat([0, 0, 1, 1])]);
const welded = weldPrimitiveGeometry({
  positions: [...positions, ...positions],
  normals: [...normals, ...normals],
  uvs: [...uvs, ...uvs],
  indices: [...quad, ...quad.map((i) => i + 4)],
  pomBounds: two,
});
assert.equal(welded.positions.length, 24);
assert.deepEqual(Array.from(welded.pomBounds!), two);

const file = 'wall.ashfox';
const source = `ashfox 1
structure wall {
 size = (8b,4b,4b);
 palette { b = bricks; c = cobblestone; }
 box { from = (0b,0b,0b); to = (3b,3b,0b); block = b; }
 box { from = (4b,0b,0b); to = (7b,3b,0b); block = c; }
 box { from = (7b,0b,1b); to = (7b,3b,3b); block = c; }
}`;
const product = compileStructureUnits(
  testStructureCatalog,
  file,
  new Map([[file, parseStructureSource(source, file)]]),
  {},
  (_o, spec) => spec,
);
const { textures, batches } = product.bakedMesh;
const texture = textures[batches[0]!.textureId]!;
const prop = {
  layer: 'opaque' as const,
  texture,
  positions,
  normals,
  uvs,
  indices: quad,
};
const packed = collapseStructureBatches([], {}, [prop], 'prop').batches[0]!;
assert.deepEqual(
  packed.pomBounds,
  repeat([packed.uvs[4]!, packed.uvs[1]!, packed.uvs[0]!, packed.uvs[3]!]),
);
const tiled = {
  ...batches[0]!,
  positions,
  normals,
  uvs: [0.25, 1, 0.25, 0, 2.5, 0, 2.5, 1],
  indices: quad,
  colors: new Array<number>(12).fill(1),
  pomBounds: repeat([0, 0, 1, 1]),
};
function repeatBatch(uvStream: number[]) {
  const pomBounds: number[] = [];
  appendQuadBounds(pomBounds, uvStream);
  return { ...tiled, uvs: uvStream, pomBounds };
}
const fractional = repeatBatch([0.25, 64, 0.25, 0, 64.5, 0, 64.5, 64]);
const compact = collapseStructureBatches([fractional], textures, [], 'compact').batches[0]!;
assert.deepEqual(
  compact.uvs,
  [0.25, 64, 0.25, 0, 1, 0, 1, 64, 1, 64, 1, 0, 64, 0, 64, 64, 64, 64, 64, 0, 64.5, 0, 64.5, 64],
);
const mirrored = repeatBatch([64.5, 0.75, -0.25, 0.75, -0.25, -64.5, 64.5, -64.5]);
const corners = collapseStructureBatches([mirrored], textures, [], 'corners').batches[0]!;
assert.equal(corners.indices.length, 9 * 6);
assert.deepEqual(corners.pomBounds.slice(0, 4), [0, 0, 0.5, 0.75]);
assert.deepEqual(corners.pomBounds.slice(-4), [0.75, 0.5, 1, 1]);

const split = collapseStructureBatches([tiled], textures, [], 'tiles').batches[0]!;
assert.equal(split.pomBounds.length, 48);
const widthOf = (i: number) => split.pomBounds[i + 2]! - split.pomBounds[i]!;
assert.equal(widthOf(0), widthOf(16) * 0.75);
assert.equal(widthOf(32), widthOf(16) * 0.5);

for (const side of [64, 128, 256]) {
  const large = repeatBatch([side, 0, 0, 0, 0, side, side, side]);
  const result = collapseStructureBatches([large], textures, [], 'large');
  assert.equal(result.batches[0], large);
  assert.equal(result.preEncoded.size, 0);
}

const makeMap = (width: number, height: number, seed: number) => ({
  width,
  height,
  rgba: publishReadonly(
    Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 31 + seed) % 251),
  ),
});
const baseColor = makeMap(16, 16, 0);
const baseProp = {
  ...prop,
  uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  texture: {
    ...texture,
    width: 16,
    height: 16,
    pbr: { baseColor, roughness: 1, metallic: 1, pomDepthM: 0.04 },
  },
};
for (const [w, h] of [
  [8, 8],
  [32, 32],
  [8, 32],
  [16, 16],
] as const) {
  const metallicRoughness = makeMap(w, h, 7);
  const normal = makeMap(h, w, 43);
  const mapped = {
    ...baseProp,
    texture: {
      ...baseProp.texture,
      pbr: { ...baseProp.texture.pbr, metallicRoughness, normal },
    },
  };
  const result = collapseStructureBatches([], {}, [mapped], 'maps');
  const batch = result.batches[0]!;
  const pk = result.preEncoded.get(batch.textureId)!;
  for (const [png, map] of [
    [pk.mrPng, metallicRoughness],
    [pk.normalPng, normal],
  ] as const) {
    const image = decodePngBytesRgba(png!)!;
    const [left, top] = [batch.uvs[0]! * image.width, batch.uvs[1]! * image.height];
    for (let y = -1; y <= 16; y++)
      for (let x = -1; x <= 16; x++) {
        const idx = (v: number, n: number) => Math.floor((Math.min(15, Math.max(0, v)) * n) / 16);
        const src = (idx(y, map.height) * map.width + idx(x, map.width)) * 4;
        const dst = ((top + y) * image.width + left + x) * 4;
        for (let c = 0; c < 4; c++) assert.equal(image.rgba[dst + c], map.rgba[src + c]);
      }
  }
}

const reliefProp = {
  ...baseProp,
  texture: {
    ...baseProp.texture,
    id: 'relief',
    pbr: {
      ...baseProp.texture.pbr,
      pomDepthM: 0.02,
      metallicRoughness: {
        width: 16,
        height: 16,
        rgba: publishReadonly(new Uint8Array(1024).fill(128)),
      },
    },
  },
};
for (const props of [[baseProp], [baseProp, reliefProp], [reliefProp, baseProp]]) {
  const result = collapseStructureBatches([], {}, props, 'depth');
  const batch = result.batches[0]!;
  assert.equal(
    result.textures[batch.textureId]!.pbr?.pomDepthM,
    props.length === 2 ? 0.02 : undefined,
  );
}

// Chart packing pure data checks (folded from chartpacking.ts).
const makeChart = (uvStream: number[]) => ({
  layer: 'opaque' as const,
  positions: uvStream.flatMap((v, i) => (i % 2 ? [v, 0] : [v])),
  normals: Array.from({ length: uvStream.length / 2 }, () => [0, 0, 1]).flat(),
  uvs: uvStream,
  indices: Array.from({ length: uvStream.length / 2 - 2 }, (_, i) => [0, i + 1, i + 2]).flat(),
});
const packChart = (tex: TextureAsset, uvStream: number[]) =>
  collapseStructureBatches([], {}, [{ ...makeChart(uvStream), texture: tex }], 'charts')
    .batches[0]!;
{
  for (const uvStream of [
    [1, 0.125, 1, 0.875, 0.25, 0.875, 0.25, 0.125],
    [1, 0.125, 0.25, 0.125, 0.25, 0.875, 1, 0.875],
  ]) {
    const raw: number[] = [];
    appendQuadBounds(raw, uvStream);
    const bytes = (stream: readonly number[]) => Buffer.from(Float64Array.from(stream).buffer);
    const golden = (rect: number[]) => bytes([rect, rect, rect, rect].flat());
    assert.deepEqual(bytes(raw), golden([0.25, 0.125, 1, 0.875]));
    assert.deepEqual(
      bytes(packChart(reliefProp.texture, uvStream).pomBounds),
      golden([5 / 32, 3 / 32, 17 / 32, 15 / 32]),
    );
  }
  const a = makeChart([0, 0, 1, 0, 0, 1]);
  const b = makeChart([0, 0, 1, 0, 1, 1, 0, 1]);
  const eligible = [
    { ...a, texture: reliefProp.texture },
    { ...b, texture: reliefProp.texture },
  ];
  const all = collapseStructureBatches([], {}, eligible, 'order');
  const none = collapseStructureBatches([], {}, [b, a], 'order');
  const mixed = collapseStructureBatches([], {}, [b, eligible[0]!, a, eligible[1]!], 'order');
  assert.equal(all.batches.length, 1);
  assert.deepEqual(mixed.batches, [...all.batches, ...none.batches]);
}

function atlasMesh(hasHeight = true, hasBounds = true, depth = 0.04) {
  const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
  const material = new THREE.MeshStandardMaterial({
    map,
    roughnessMap: hasHeight ? map : null,
  });
  material.userData.pomDepthM = depth;
  const geometry = new THREE.BoxGeometry();
  if (hasBounds) {
    geometry.setAttribute(
      POM_BOUNDS_ATTRIBUTE.toLowerCase(),
      new THREE.Uint16BufferAttribute(
        new Uint16Array(geometry.getAttribute('position').count * 4),
        4,
        true,
      ),
    );
  }
  return new THREE.Mesh(geometry, material);
}
function compileMat(material: THREE.MeshStandardMaterial) {
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
}
function checkProgram(hasHeight: boolean, hasBounds: boolean, depth: number) {
  const mesh = atlasMesh(hasHeight, hasBounds, depth);
  try {
    bindWorldRootPom(mesh, mesh, { quality: 'high' });
    const shader = compileMat(mesh.material);
    const enabled = hasHeight && hasBounds && depth <= 0.05;
    assert.equal(mesh.material.customProgramCacheKey().includes('|pom:'), enabled);
    assert.equal(shader.fragmentShader.includes('ashfoxTerrainPomUv'), enabled);
    if (enabled) {
      mesh.geometry.deleteAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase());
      bindWorldRootPom(mesh, mesh, { quality: 'high' });
      assert.ok(!mesh.material.customProgramCacheKey().includes('|pom:'));
      return shader.fragmentShader;
    }
  } finally {
    mesh.geometry.dispose();
    mesh.material.dispose();
    mesh.material.map!.dispose();
  }
}
const pomFragShader = checkProgram(true, true, 0.05)!;
checkProgram(true, true, 0.051);
checkProgram(true, false, 0.04);
checkProgram(false, true, 0.04);

// Variants & rebind checks.
{
  const first = atlasMesh();
  const baked = new THREE.Mesh(first.geometry.clone(), first.material);
  baked.geometry.setAttribute(
    WORLD_LIGHT_ST_ATTRIBUTE.toLowerCase(),
    new THREE.Float32BufferAttribute(
      new Float32Array(baked.geometry.getAttribute('position').count * 4),
      4,
    ),
  );
  const root = new THREE.Group().add(first, baked);
  const atmo = createAshfoxWorldAtmosphere(new THREE.Scene(), undefined, {
    quality: 'high',
  });
  try {
    atmo.attach(new THREE.Group());
    for (let i = 0; i < 2; i++) {
      atmo.prepareRoot(root);
      assert.notEqual(first.material, baked.material);
      assert.equal(Boolean(baked.material.defines?.ASHFOX_HAS_LIGHT_BAKE), true);
    }
  } finally {
    atmo.dispose();
    first.geometry.dispose();
    baked.geometry.dispose();
    first.material.map!.dispose();
    first.material.dispose();
  }
  const mesh = atlasMesh();
  try {
    bindWorldRootPom(mesh, mesh, {
      quality: 'high',
      sunElevation: { value: 0.8 },
    });
    const s = compileMat(mesh.material);
    const key = mesh.material.customProgramCacheKey();
    mesh.material.userData.pomDepthM = 0.01;
    const sunElevation = { value: 0.3 };
    bindWorldRootPom(mesh, mesh, {
      quality: 'high',
      sunElevation,
      waterTuning: { ...WORLD_WATER_TUNING, pomFadeStartM: 2, pomFadeEndM: 6 },
    });
    assert.equal(mesh.material.customProgramCacheKey(), key);
    sunElevation.value = 0.2;
    assert.equal(s.uniforms.uAshfoxAtlasDepth!.value, 0.01);
    assert.equal(s.uniforms.uAshfoxSunElevation!.value, 0.2);
    assert.equal(s.uniforms.uAshfoxPomFadeStart!.value, 2);
    assert.equal(s.uniforms.uAshfoxPomFadeEnd!.value, 6);
  } finally {
    mesh.geometry.dispose();
    mesh.material.map!.dispose();
    mesh.material.dispose();
  }
}

function viewReader(doc: GltfDocument, bin: Uint8Array, compressed: boolean) {
  return (index: number) => {
    const view = doc.bufferViews![doc.accessors![index]!.bufferView]!;
    const ext = view.extensions?.EXT_meshopt_compression;
    if (compressed) assert.ok(ext);
    const raw = ext
      ? decodeMeshoptGltfView(bin.subarray(ext.byteOffset, ext.byteOffset + ext.byteLength), ext)
      : bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
    assert.ok(raw);
    return new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
  };
}

function checkGlb(
  glb: Uint8Array,
  compressed: boolean,
  expected = 2,
  repeatCount = 0,
): number[][] | undefined {
  const length = new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length))) as GltfDocument;
  const read = viewReader(doc, glb.subarray(28 + length), compressed);
  let textured = 0;
  let capturedFaces: number[][] | undefined;
  for (const mesh of doc.meshes!)
    for (const prim of mesh.primitives) {
      const id = prim.attributes[POM_BOUNDS_ATTRIBUTE];
      assert.equal(id !== undefined, Boolean(doc.materials![prim.material!]!.extras?.pomDepthM));
      if (id === undefined) continue;
      textured++;
      const accessor = doc.accessors![id]!;
      assert.equal(accessor.type, POM_BOUNDS_LAYOUT.type);
      assert.equal(accessor.componentType, POM_BOUNDS_LAYOUT.componentType);
      assert.equal(accessor.normalized, true);
      const values = read(id);
      const ids = read(prim.indices!);
      const face = (index: number) => values.slice(index * 4, index * 4 + 4);
      const unique = new Set<string>();
      const uv = repeatCount ? doc.accessors![prim.attributes.TEXCOORD_0!] : undefined;
      const spans = new Map<number, number[]>();
      const coords = uv && read(prim.attributes.TEXCOORD_0!);
      const readU = (index: number) =>
        coords![
          (index * doc.bufferViews![uv!.bufferView]!.byteStride! + (uv!.byteOffset ?? 0)) / 2
        ]!;
      for (let i = 0; i < ids.length; i += 3) {
        const rect = face(ids[i]!);
        assert.deepEqual(rect, face(ids[i + 1]!));
        assert.deepEqual(rect, face(ids[i + 2]!));
        assert.ok(rect[0]! < rect[2]! && rect[1]! < rect[3]!);
        unique.add(rect.join(','));
        if (coords) {
          const left = Math.min(readU(ids[i]!), readU(ids[i + 1]!), readU(ids[i + 2]!));
          const normalized = Array.from(rect, (v) => v / POM_BOUNDS_LAYOUT.max);
          assert.deepEqual(spans.get(left) ?? normalized, normalized);
          spans.set(left, normalized);
        }
      }
      assert.ok(unique.size >= 2);
      if (repeatCount) {
        assert.equal(accessor.count, repeatCount * 12);
        assert.equal(spans.size, 3);
        capturedFaces = [...spans].sort(([a], [b]) => a - b).map(([, f]) => f);
      }
    }
  assert.equal(textured, expected);
  return capturedFaces;
}

const copies = Array.from({ length: 32 }, (_, i) => i);
const stack = {
  ...fractional,
  positions: copies.flatMap((z) => positions.map((x, i) => (i % 3 === 2 ? z : x))),
  normals: copies.flatMap(() => normals),
  colors: copies.flatMap(() => fractional.colors),
  uvs: copies.flatMap(() => fractional.uvs),
  indices: copies.flatMap((z) => quad.map((i) => i + 4 * z)),
  pomBounds: copies.flatMap(() => fractional.pomBounds),
};
const large = {
  ...product,
  bakedMesh: { ...product.bakedMesh, batches: [stack] },
};
const clipped = {
  ...product,
  bakedMesh: {
    ...product.bakedMesh,
    batches: [repeatBatch([0.25, 8, 0.25, 0, 24.5, 0, 24.5, 8])],
  },
};
const { compiled } = buildStructureGltf(large, { includeLods: false });
const rawFaces = checkGlb(buildGlb(compiled.document, compiled.binary), false, 1, copies.length)!;
checkGlb(buildStructureGlbBytes(clipped, { includeLods: false }), false, 1);
checkGlb(buildStructureGlbBytes(product), false);

// 2. Real Chrome WebGL2 execution of shipped atlasBounds / atlasEdgeFade / pomClamp / pomSun GLSL.
const runAll = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  const compressedFaces = checkGlb(
    buildStructureGlbBytes(large, { includeLods: false }),
    true,
    1,
    copies.length,
  )!;
  const glb = buildStructureGlbBytes(product);
  assert.deepEqual(glb, buildStructureGlbBytes(product));
  checkGlb(glb, true);
  checkGlb(buildStructureGlbBytes(clipped, { includeLods: false }), true, 1);

  const extractFn = (name: string) => {
    const start = pomFragShader.search(new RegExp(`(?:float|vec[234])\\s+${name}\\s*\\(`));
    assert.ok(start >= 0, `missing ${name}`);
    let depth = 0;
    let i = pomFragShader.indexOf('{', start);
    for (; i < pomFragShader.length; i++) {
      if (pomFragShader[i] === '{') depth++;
      else if (pomFragShader[i] === '}' && --depth === 0) return pomFragShader.slice(start, i + 1);
    }
    throw new Error(`unclosed ${name}`);
  };
  const pomGlsl = [
    '#define ASHFOX_POM_SHADOW_STEPS 4',
    'const float uAshfoxSunElevation = 1.0;',
    emitGlslCore('noise', 'surface', 'terrainPom'),
    extractFn('ashfoxAtlasBounds'),
    extractFn('ashfoxAtlasEdgeFade'),
    'float ashfoxPomFetch(vec2 uv, float layer) { return uv.x > 0.5 ? 1.0 : 0.0; }',
    extractFn('ashfoxPomSun'),
  ].join('\n');

  const probes: string[] = [];
  for (const tile of [-3, 0, 2]) {
    const uv = [tile + 0.5, 0.5 - tile];
    const raw = repeatBatch([
      tile,
      -tile,
      tile + 1,
      -tile,
      tile + 1,
      1 - tile,
      tile,
      1 - tile,
    ]).pomBounds.slice(0, 4);
    probes.push(`ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})`);
    probes.push(
      `vec4(ashfoxAtlasEdgeFade(vec2(${gf(tile + 0.5)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), ashfoxAtlasEdgeFade(vec2(${gf(tile)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), ashfoxAtlasEdgeFade(vec2(${gf(tile + 1.5 / 16)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), 0.0)`,
    );
    probes.push(
      `vec4(ashfoxPomClamp(${gv(uv)}, vec2(-0.25, 0.0), 0.125, ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})), ashfoxPomClamp(${gv(uv)}, vec2(0.25, 0.0), 0.125, ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})))`,
    );
  }
  const faceStart = probes.length;
  for (const [index, x] of [
    [0, 0.26],
    [1, 32.5],
    [2, 64.49],
  ] as const) {
    const f = compressedFaces[index]!;
    probes.push(
      `vec4(ashfoxAtlasEdgeFade(vec2(${gf(x)}, 0.5), ashfoxAtlasBounds(vec2(${gf(x)}, 0.5), ${gv(f)}), vec2(16.0)), 0.0, 0.0, 1.0)`,
    );
  }
  const sunIdx = probes.length;
  const f2 = rawFaces[2]!;
  probes.push(
    `vec4(ashfoxPomClamp(vec2(64.45, 0.5), vec2(0.1, 0.0), 0.05, ashfoxAtlasBounds(vec2(64.45, 0.5), ${gv(f2)}) + vec4(1.0, 1.0, -1.0, -1.0) / 32.0), ashfoxPomSun(vec3(ashfoxPomClamp(vec2(64.45, 0.5), vec2(0.1, 0.0), 0.05, ashfoxAtlasBounds(vec2(64.45, 0.5), ${gv(f2)}) + vec4(1.0, 1.0, -1.0, -1.0) / 32.0), 1.0), vec2(64.45, 0.5), vec3(1.0, 0.0, 1.0), 0.0, 0.05, 1.0, ashfoxAtlasBounds(vec2(64.45, 0.5), ${gv(f2)}) + vec4(1.0, 1.0, -1.0, -1.0) / 32.0), 0.0)`,
  );

  // Chart-packing edge fades in WebGL2
  const chartStart = probes.length;
  const chartExpected: number[] = [];
  const cap = Array.from({ length: 8 }, (_, i) => [
    0.5 + 0.5 * Math.cos((i * Math.PI) / 4),
    0.5 + 0.5 * Math.sin((i * Math.PI) / 4),
  ]).flat();
  for (const [uvStream, pt, fade] of [
    [[0, 0, 1, 0, 0, 1], [0.5, 0.499], 0],
    [cap, [0.85, 0.85], 0],
    [[0.5, 0, 1, 0.5, 0.5, 1, 0, 0.5], [0.74, 0.74], 0],
    [[0, 0, 1, 0, 1, 1, 0, 1], [0.5, 0.5], 1],
  ] as [number[], number[], number][]) {
    const raw = makeChart(uvStream);
    const pk = packChart(reliefProp.texture, uvStream);
    for (const [rect, uvPt, size] of [
      [propFaceBounds(uvStream, raw.indices).slice(0, 4), pt, 16],
      [pk.pomBounds.slice(0, 4), pt.map((v) => (1 + v * 16) / 32), 32],
    ] as const) {
      probes.push(
        `vec4(ashfoxAtlasEdgeFade(${gv(uvPt)}, ${gv(rect)}, vec2(${gf(size)})), 0.0, 0.0, 1.0)`,
      );
      chartExpected.push(fade);
    }
  }

  const [rows] = await runWebgl2Probes([
    {
      label: 'atlas-pom',
      glsl: pomGlsl,
      main: probeSwitch(probes),
      count: probes.length,
    },
  ]);
  [-3, 0, 2].forEach((tile, i) => {
    assert.deepEqual([...rows![i * 3]!], [tile, -tile || 0, tile + 1, 1 - tile]);
    assert.deepEqual(rows![i * 3 + 1]!.slice(0, 3), [1, 0, 0.5]);
    assert.ok(Math.abs(rows![i * 3 + 2]![0] - (tile + 0.5 - 0.125)) < 1e-5);
    assert.ok(Math.abs(rows![i * 3 + 2]![2] - (tile + 0.5 + 0.125)) < 1e-5);
  });
  assert.equal(rows![faceStart]![0], 0);
  assert.equal(rows![faceStart + 1]![0], 1);
  assert.equal(rows![faceStart + 2]![0], 0);
  assert.ok(Math.abs(rows![sunIdx]![0] - 64.46875) < 1e-4, `clamped hit X: ${rows![sunIdx]![0]}`);
  assert.equal(rows![sunIdx]![2], 1, 'clamped shadow march stays unoccluded');
  chartExpected.forEach((exp, i) => {
    assert.equal(rows![chartStart + i]![0], exp, `chart edge fade ${i}`);
  });
  console.log('atlasbounds: packing, GLB meshopt & real WebGL2 POM bounds verified');
};

registerTest(runAll());
