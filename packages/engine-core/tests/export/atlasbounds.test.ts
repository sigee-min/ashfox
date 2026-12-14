import { testStructureCatalog } from '../support/look';
import { checkChartPacking } from './chartpacking';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';
import { buildGlb } from '../../src/export/targets/gltf/mesh/glb';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';
import { publishReadonly } from '../../src/readonlyBuffer';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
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
import { appendQuadBounds, propFaceBounds } from '../../src/compiler/structure/mesh/faceBounds';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';

import { weldPrimitiveGeometry } from '../../src/export/targets/gltf/mesh/weldPrimitive';
import {
  decodeMeshoptGltfView,
  waitForMeshoptEncoder,
} from '../../src/export/targets/gltf/mesh/meshopt';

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
 palette { b = "minecraft:bricks"; c = "minecraft:cobblestone"; }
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
const prop = { layer: 'opaque' as const, texture, positions, normals, uvs, indices: quad };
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
function repeatBatch(uvs: number[]) {
  const pomBounds: number[] = [];
  appendQuadBounds(pomBounds, uvs);
  return { ...tiled, uvs, pomBounds };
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
for (let i = 0; i < 3; i++) {
  const off = i * 8;
  assert.deepEqual(
    split.pomBounds.slice(i * 16, i * 16 + 16),
    repeat([split.uvs[off]!, split.uvs[off + 3]!, split.uvs[off + 4]!, split.uvs[off + 1]!]),
  );
}
const width = (i: number) => split.pomBounds[i + 2]! - split.pomBounds[i]!;
assert.equal(width(0), width(16) * 0.75);
assert.equal(width(32), width(16) * 0.5);

// An over-budget layer must retain the original streams before welding.
for (const side of [64, 128, 256]) {
  const large = repeatBatch([side, 0, 0, 0, 0, side, side, side]);
  const result = collapseStructureBatches([large], textures, [], 'large');
  assert.equal(result.batches[0], large);
  assert.equal(result.preEncoded.size, 0);
  assert.equal(result.batches[0]!.positions.length, 12);
  const mixed = collapseStructureBatches([large, tiled], textures, [prop], 'mixed');
  assert.equal(mixed.batches.length, 2);
  assert.equal(mixed.batches[1], large);
  assert.equal(mixed.batches[0]!.positions.length, 48);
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
    texture: { ...baseProp.texture, pbr: { ...baseProp.texture.pbr, metallicRoughness, normal } },
  };
  const result = collapseStructureBatches([], {}, [mapped], 'maps');
  const batch = result.batches[0]!;
  const packed = result.preEncoded.get(batch.textureId)!;
  for (const [png, map] of [
    [packed.mrPng, metallicRoughness],
    [packed.normalPng, normal],
  ] as const) {
    const image = decodePngBytesRgba(png!)!;
    const left = batch.uvs[0]! * image.width;
    const top = batch.uvs[1]! * image.height;
    for (let y = -1; y <= 16; y++)
      for (let x = -1; x <= 16; x++) {
        const index = (v: number, n: number) => Math.floor((Math.min(15, Math.max(0, v)) * n) / 16);
        const src = (index(y, map.height) * map.width + index(x, map.width)) * 4;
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
  const mixed = props.length === 2;
  assert.equal(result.textures[batch.textureId]!.pbr?.pomDepthM, mixed ? 0.02 : undefined);
  if (!mixed) assert.equal(batch.pomBounds.length, 0);
  else {
    const flat = props.indexOf(baseProp) * 16;
    assert.deepEqual(batch.pomBounds.slice(flat, flat + 16), new Array(16).fill(0));
    const live = 16 - flat;
    assert.ok(batch.pomBounds[live + 2]! > batch.pomBounds[live]!);
  }
}

function atlasMesh(hasHeight = true, hasBounds = true, depth = 0.04) {
  const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
  const material = new THREE.MeshStandardMaterial({ map, roughnessMap: hasHeight ? map : null });
  material.userData.pomDepthM = depth;
  const geometry = new THREE.BoxGeometry();
  if (hasBounds)
    geometry.setAttribute(
      POM_BOUNDS_ATTRIBUTE.toLowerCase(),
      new THREE.Uint16BufferAttribute(
        new Uint16Array(geometry.getAttribute('position').count * 4),
        4,
        true,
      ),
    );
  return new THREE.Mesh(geometry, material);
}

function compile(material: THREE.MeshStandardMaterial) {
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
}

function checkTileSamples(shader: string) {
  for (const tile of [-3, 0, 2]) {
    const uv = [tile + 0.5, 0.5 - tile];
    const raw = repeatBatch([tile, -tile, tile + 1, -tile, tile + 1, 1 - tile, tile, 1 - tile]);
    const bounds = evaluateKernel(shader, 'ashfoxAtlasBounds', [uv, raw.pomBounds.slice(0, 4)]);
    assert.deepEqual(bounds, [tile, -tile || 0, tile + 1, 1 - tile]);
    const fade = (x: number) =>
      evaluateKernel(shader, 'ashfoxAtlasEdgeFade', [[x + tile, uv[1]!], bounds, [16, 16]]);
    assert.equal(fade(0.5), 1);
    assert.equal(fade(0), 0);
    assert.equal(fade(1.5 / 16), 0.5);
    for (const offset of [-0.25, 0.25]) {
      assert.deepEqual(evaluateKernel(shader, 'ashfoxPomClamp', [uv, [offset, 0], 0.125, bounds]), [
        tile + 0.5 + offset / 2,
        uv[1],
      ]);
    }
  }
}

function checkEdges(shader: string, faces: number[][]) {
  for (let i = 0; i < faces.length; i++) {
    const source = compact.pomBounds.slice(i * 16, i * 16 + 4);
    assert.deepEqual(
      faces[i],
      source.map((x) => Math.round(x * POM_BOUNDS_LAYOUT.max) / POM_BOUNDS_LAYOUT.max),
    );
  }
  for (const [index, x, fade] of [
    [0, 0.26, 0],
    [1, 32.5, 1],
    [2, 64.49, 0],
  ] as const) {
    const uv = [x, 0.5];
    const rect = evaluateKernel(shader, 'ashfoxAtlasBounds', [uv, faces[index]!]);
    assert.equal(evaluateKernel(shader, 'ashfoxAtlasEdgeFade', [uv, rect, [16, 16]]), fade);
  }
  const origin = [64.45, 0.5];
  const rect = evaluateKernel(shader, 'ashfoxAtlasBounds', [origin, faces[2]!]);
  assert.ok(Array.isArray(rect));
  const inset = rect.map((x, i) => x + (i < 2 ? 1 : -1) / 32);
  const hit = evaluateKernel(shader, 'ashfoxPomClamp', [origin, [0.1, 0], 0.05, inset]);
  assert.ok(Array.isArray(hit) && Math.abs(hit[0] - 64.46875) < 0.00001);
  // Resolve uniforms and loop syntax for the scalar kernel interpreter.
  const sun = shader
    .replaceAll('ASHFOX_POM_SHADOW_STEPS', '4')
    .replaceAll('uAshfoxSunElevation', '1.0')
    .replaceAll('++i', 'i++')
    .replaceAll('return 1.0;', '{ return 1.0; }');
  const samples: number[] = [];
  const light = evaluateKernel(
    sun,
    'ashfoxPomSun',
    [[...hit, 1], origin, [1, 0, 1], 0, 0.05, 1, inset],
    {
      ashfoxPomFetch: (uv: GlslValue) => {
        assert.ok(Array.isArray(uv));
        samples.push(uv[0]);
        return uv[0] > 0.5 ? 1 : 0;
      },
    },
  );
  assert.equal(samples.length, 4);
  assert.ok(samples.every((x) => Math.abs(x - 0.46875) < 0.00001));
  assert.equal(light, 1);
}

function program(hasHeight: boolean, hasBounds: boolean, depth: number) {
  const mesh = atlasMesh(hasHeight, hasBounds, depth);
  const { material, geometry } = mesh;
  try {
    bindWorldRootPom(mesh, mesh, { quality: 'high' });
    const shader = compile(material);
    const enabled = hasHeight && hasBounds && depth <= 0.05;
    assert.equal(material.customProgramCacheKey().includes('|pom:'), enabled);
    assert.equal(shader.fragmentShader.includes('ashfoxTerrainPomUv'), enabled);
    if (enabled) {
      checkTileSamples(shader.fragmentShader);
      // The area guard must stay inside the positive-depth path for exact edge lighting.
      assert.match(shader.fragmentShader, /if \(ashfoxDepth > 0\.0\) \{\s+float area =/);
      geometry.deleteAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase());
      bindWorldRootPom(mesh, mesh, { quality: 'high' });
      assert.ok(!material.customProgramCacheKey().includes('|pom:'));
      return shader.fragmentShader;
    }
  } finally {
    geometry.dispose();
    material.dispose();
    material.map!.dispose();
  }
}
const shader = program(true, true, 0.05)!;
checkChartPacking(reliefProp.texture, shader);
program(true, true, 0.051);
program(true, false, 0.04);
program(false, true, 0.04);

function checkVariants() {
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
  const atmo = createAshfoxWorldAtmosphere(new THREE.Scene(), undefined, { quality: 'high' });
  try {
    atmo.attach(new THREE.Group());
    const declaration = 'attribute vec4 ' + POM_BOUNDS_ATTRIBUTE.toLowerCase() + ';';
    for (let i = 0; i < 2; i++) {
      atmo.prepareRoot(root);
      assert.notEqual(first.material, baked.material);
      for (const mesh of [first, baked]) {
        const shader = compile(mesh.material);
        assert.equal(shader.vertexShader.split(declaration).length - 1, 1);
        assert.equal(Boolean(mesh.material.defines?.ASHFOX_HAS_LIGHT_BAKE), mesh === baked);
      }
    }
  } finally {
    atmo.dispose();
    first.geometry.dispose();
    baked.geometry.dispose();
    first.material.map!.dispose();
    first.material.dispose();
  }
}
checkVariants();

function checkRebind() {
  const mesh = atlasMesh();
  const { material } = mesh;
  try {
    bindWorldRootPom(mesh, mesh, { quality: 'high', sunElevation: { value: 0.8 } });
    const shader = compile(material);
    const key = material.customProgramCacheKey();
    const version = material.version;
    assert.equal(shader.uniforms.uAshfoxAtlasDepth!.value, 0.04);
    material.userData.pomDepthM = 0.01;
    const sunElevation = { value: 0.3 };
    const waterTuning = { ...WORLD_WATER_TUNING, pomFadeStartM: 2, pomFadeEndM: 6 };
    bindWorldRootPom(mesh, mesh, { quality: 'high', sunElevation, waterTuning });
    assert.equal(material.customProgramCacheKey(), key);
    assert.equal(material.version, version);
    sunElevation.value = 0.2;
    for (const { uniforms } of [shader, compile(material)]) {
      assert.equal(uniforms.uAshfoxAtlasDepth!.value, 0.01);
      assert.equal(uniforms.uAshfoxSunElevation!.value, 0.2);
      assert.equal(uniforms.uAshfoxPomFadeStart!.value, 2);
      assert.equal(uniforms.uAshfoxPomFadeEnd!.value, 6);
    }
  } finally {
    mesh.geometry.dispose();
    material.map!.dispose();
    material.dispose();
  }
}
checkRebind();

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

function checkGlb(glb: Uint8Array, compressed: boolean, expected = 2, repeatCount = 0) {
  const length = new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length))) as GltfDocument;
  const read = viewReader(doc, glb.subarray(28 + length), compressed);
  let textured = 0;
  for (const mesh of doc.meshes!)
    for (const prim of mesh.primitives) {
      const id = prim.attributes[POM_BOUNDS_ATTRIBUTE];
      const depth = doc.materials![prim.material!]!.extras?.pomDepthM;
      assert.equal(id !== undefined, Boolean(depth));
      if (id === undefined) continue;
      textured++;
      const accessor = doc.accessors![id]!;
      assert.equal(accessor.type, POM_BOUNDS_LAYOUT.type);
      assert.equal(accessor.componentType, POM_BOUNDS_LAYOUT.componentType);
      assert.equal(accessor.normalized, true);
      assert.equal(accessor.count, doc.accessors![prim.attributes.POSITION]!.count);
      const values = read(id);
      const ids = read(prim.indices!);
      const face = (index: number) => values.slice(index * 4, index * 4 + 4);
      const unique = new Set<string>();
      const uv = repeatCount ? doc.accessors![prim.attributes.TEXCOORD_0!] : undefined;
      const spans = new Map<number, number[]>();
      // The positive texture transform preserves the order of encoded U coordinates.
      const coords = uv && read(prim.attributes.TEXCOORD_0!);
      if (uv) assert.equal(uv.componentType, 5123);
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
        assert.equal(unique.size, 3);
        assert.equal(spans.size, 3);
        checkEdges(
          shader,
          [...spans].sort(([a], [b]) => a - b).map(([, face]) => face),
        );
      }
    }
  assert.equal(textured, expected);
}
const clipped = {
  ...product,
  bakedMesh: {
    ...product.bakedMesh,
    batches: [repeatBatch([0.25, 8, 0.25, 0, 24.5, 0, 24.5, 8])],
  },
};
// A single compact quad falls below meshopt's extension cost. Stack distinct
// faces so both the bounds and indices are actually compressed.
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
const large = { ...product, bakedMesh: { ...product.bakedMesh, batches: [stack] } };
const { compiled } = buildStructureGltf(large, { includeLods: false });
checkGlb(buildGlb(compiled.document, compiled.binary), false, 1, copies.length);
checkGlb(buildStructureGlbBytes(clipped, { includeLods: false }), false, 1);
checkGlb(buildStructureGlbBytes(product), false);
const pending = waitForMeshoptEncoder().then(() => {
  checkGlb(buildStructureGlbBytes(large, { includeLods: false }), true, 1, copies.length);
  const glb = buildStructureGlbBytes(product);
  assert.deepEqual(glb, buildStructureGlbBytes(product));
  checkGlb(glb, true);
  checkGlb(buildStructureGlbBytes(clipped, { includeLods: false }), true, 1);
});
globalThis.__ashfoxEngineTestPromises?.push(pending);
