import assert from 'node:assert/strict';
import * as THREE from 'three';
import { POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../../library/sdk/spec/surface';
import { bindWorldRootPom } from '../../../library/sdk/three/adapters/v185';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
} from '../../../engine-core/src';
import {
  buildPackedStructureAtlases,
  buildStructureTileTextures,
  structureTileTextureId,
  tileLayerKey,
} from '../../../engine-core/src/compiler/structure/mesh/atlasSheet';
import {
  cachedStructureTile,
  tileIdentity,
  tileMeanSrgb,
} from '../../../engine-core/src/compiler/structure/mesh/atlasTiles';
import { decodePngBytesRgba } from '../../../engine-core/src/audit/raster/pngDecode';
import { waitForMeshoptEncoder } from '../../../engine-core/src/export/targets/gltf/mesh/meshopt';
import { rasterSurfaceAtlas } from '../../../engine-core/src/export/targets/gltf/world/worldAtlasCustom';
import { bakeLeafCluster } from '../../../engine-core/src/textures/surface/leafCluster';
import {
  PbrPackValidationError,
  bakePbrSurfaceTile,
  resolvePbrMapPack,
} from '../../../engine-core/src/textures/surface/pbrPack';
import { encodeAtlasPng } from '../../../engine-core/src/export/targets/gltf/material/atlasPack';
import { crc32 } from '@ashfox/internal-contracts';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../engine-core/src/settings';
import { bakeProceduralSurface, wrapIdx } from '../../../engine-core/src/textures/procedural/noise';
import { tileSurfaceNormals } from '../../../engine-core/src/textures/surface/normals';
import { surfaceSampler } from '../../../engine-core/src/textures/surface/surfaceField';
import {
  checkTerrainAtlasGrid,
  sliceAtlasToArrayBuffer,
} from '../../../library/sdk/three/core/worldWaterMath';
import { terrainAtlasSpec } from '../../../engine-core/src/export/targets/gltf/world/worldAtlasSpec';
import {
  emitGlslCore,
  gf,
  gv,
  probeSwitch,
  runWebgl2Probes,
} from '../../../engine-core/tests/support/chromeHarness';
import {
  glbDecoderReady,
  parseGlb,
  readAccessor,
  type BufferViewCache,
} from '../../../engine-core/tests/support/glb';
import { testStructureCatalog, testSurfaceCatalog } from '../../../engine-core/tests/support/look';
import { registerTest } from '../../../engine-core/tests/support/pending';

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

const mesh = atlasMesh(true, true, 0.05);
bindWorldRootPom(mesh, mesh, {
  quality: 'high',
  sunElevation: { value: 0.8 },
});
const pomFragShader = compileMat(mesh.material).fragmentShader;
assert.ok(mesh.material.customProgramCacheKey().includes('|pom:'));
assert.ok(pomFragShader.includes('ashfoxTerrainPomUv'));
mesh.geometry.dispose();
mesh.material.map!.dispose();
mesh.material.dispose();

function checkGlb(glb: Uint8Array, compressed: boolean): void {
  const { doc, bin } = parseGlb(glb);
  const bvCache: BufferViewCache = new Map();
  const repeats = new Set<number>();
  let atlases = 0;
  for (const m of doc.meshes) {
    for (const prim of m.primitives) {
      const id = prim.attributes[POM_BOUNDS_ATTRIBUTE];
      const material = doc.materials![prim.material!]!;
      assert.equal(id !== undefined, Boolean(material.extras?.pomDepthM));
      if (id === undefined) continue;
      const tiles = material.extras!.ashfoxTerrainArray!.rects!;
      const accessor = doc.accessors[id]!;
      assert.equal(accessor.type, POM_BOUNDS_LAYOUT.type);
      assert.equal(accessor.componentType, POM_BOUNDS_LAYOUT.componentType);
      assert.equal(accessor.normalized, true);
      const values = readAccessor(doc, bin, id, bvCache);
      const ids = readAccessor(doc, bin, prim.indices!, bvCache);
      const unique = new Set<string>();
      for (const vertex of ids) {
        const rect = Array.from(values.subarray(vertex * 4, vertex * 4 + 4));
        assert.ok(rect[0]! < rect[2]! && rect[1]! < rect[3]!);
        unique.add(rect.join(','));
      }
      if (tiles.length > 1) {
        atlases++;
        if (compressed) {
          assert.ok(doc.bufferViews[accessor.bufferView!]!.extensions?.EXT_meshopt_compression);
        }
        const max = POM_BOUNDS_LAYOUT.max;
        const expected = tiles.map(([u, v, w, h]) =>
          [u, v, u + w, v + h].map((x) => Math.round(x * max) / max).join(','),
        );
        assert.equal(unique.size, tiles.length);
        assert.deepEqual(unique, new Set(expected));
      } else {
        assert.deepEqual(tiles, [[0, 0, 1, 1]]);
        assert.deepEqual([...unique], ['0,0,1,1']);
        const height = material.pbrMetallicRoughness!.metallicRoughnessTexture!;
        const texture = doc.textures![height.index]!;
        const sampler = doc.samplers![texture.sampler!]!;
        assert.deepEqual([sampler.wrapS, sampler.wrapT], [10497, 10497]);
        assert.ok(readAccessor(doc, bin, prim.attributes.TEXCOORD_0!, bvCache).some((x) => x > 1));
        repeats.add(texture.source!);
      }
    }
  }
  assert.equal(atlases, 1);
  assert.equal(repeats.size, 2);
}

checkGlb(buildStructureGlbBytes(product), false);

{
  // Real rasterSurfaceAtlas contract: distinct X/Y sampling and baked basin potential.
  const brickRecord = testSurfaceCatalog.surfaces.find((e) => e.value.tiles.includes('bricks'))!;
  const atlas = rasterSurfaceAtlas([brickRecord]);
  const colSet = new Set<number>();
  const rowSet = new Set<number>();
  const brickBasin = bakePbrSurfaceTile(brickRecord.recipe.value, 128).basinPotential;
  assert.deepEqual([atlas.spec.width, atlas.spec.height], [128, 128]);
  for (let i = 0; i < atlas.spec.width; i++) {
    const ci = i * 4;
    const ri = i * atlas.spec.width * 4;
    colSet.add((atlas.base[ci]! << 16) | (atlas.base[ci + 1]! << 8) | atlas.base[ci + 2]!);
    rowSet.add((atlas.base[ri]! << 16) | (atlas.base[ri + 1]! << 8) | atlas.base[ri + 2]!);
    assert.equal(atlas.normal[ci + 3], Math.round(brickBasin[i]! * 255));
  }
  assert.ok(colSet.size > 1 && rowSet.size > 1);
}

// Authored roughness preservation and periodic, relief-aware multiscale cavity AO contract.
{
  const findRecipe = (id: string) => {
    const entry = testSurfaceCatalog.surfaces.find((e) => e.recipe.id === id);
    assert.ok(entry && !('shape' in entry.recipe.value), `missing stdlib surface recipe ${id}`);
    return entry.recipe.value;
  };
  const checkAuthoredRoughness = (id: string) => {
    const recipe = findRecipe(id);
    const raw = surfaceSampler(recipe, DEFAULT_ASHFOX_SETTINGS.blocks, 128);
    const baked = bakePbrSurfaceTile(recipe, 128);
    let maxErr = 0;
    let minR = 1;
    let maxR = 0;
    let sumR = 0;
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 128; x++) {
        const expected = raw((x + 0.5) / 128, (y + 0.5) / 128).roughness;
        const actual = baked.roughness[y * 128 + x]!;
        maxErr = Math.max(maxErr, Math.abs(actual - expected));
        if (actual < minR) minR = actual;
        if (actual > maxR) maxR = actual;
        sumR += actual;
      }
    }
    assert.ok(maxErr < 1e-6, `${id} roughness drifted from authored value by ${maxErr}`);
    assert.ok(
      minR >= 0 && maxR <= 1 && Number.isFinite(minR) && Number.isFinite(maxR),
      `${id} roughness [${minR}, ${maxR}] out of unit range`,
    );
    return { recipe, baked, minR, maxR, meanR: sumR / baked.roughness.length };
  };
  // Material-specific semantic invariants: PBR roughness separation and sculpted turf cavity AO.
  const grass = checkAuthoredRoughness('grass_top_texture');
  assert.ok(
    grass.minR >= 0.78 &&
      grass.maxR <= 0.95 &&
      grass.meanR >= 0.8 &&
      grass.maxR - grass.minR >= 0.04,
    `grass_top_texture roughness contrast regressed: min=${grass.minR} mean=${grass.meanR} max=${grass.maxR}`,
  );
  {
    const { ao, height } = grass.baked;
    const n = ao.length;
    let minAo = 1;
    let sumAo = 0;
    let deepCount = 0;
    let litCount = 0;
    let highSum = 0;
    let highCount = 0;
    let lowSum = 0;
    let lowCount = 0;
    const highCut = grass.recipe.relief * 0.5;
    const lowCut = grass.recipe.relief * 0.25;
    for (let i = 0; i < n; i++) {
      const a = ao[i]!;
      const h = height[i]!;
      if (a < minAo) minAo = a;
      sumAo += a;
      if (a < 0.75) deepCount++;
      if (a >= 0.95) litCount++;
      if (h >= highCut) {
        highSum += a;
        highCount++;
      } else if (h < lowCut) {
        lowSum += a;
        lowCount++;
      }
    }
    const meanAo = sumAo / n;
    const deepFrac = deepCount / n;
    const litFrac = litCount / n;
    const highMean = highSum / highCount;
    const lowMean = lowSum / lowCount;
    assert.ok(minAo > 0.34 && minAo < 0.65, `turf cavity AO min out of range: ${minAo}`);
    assert.ok(meanAo > 0.6 && meanAo < 0.95, `turf cavity AO mean out of range: ${meanAo}`);
    assert.ok(
      deepFrac > 0.04 && deepFrac < 0.45,
      `turf deep crevice share out of range: ${deepFrac}`,
    );
    assert.ok(litFrac > 0.1, `turf lit share too low: ${litFrac}`);
    assert.ok(
      highCount > 0 && lowCount > 0 && highMean > 0.85 && lowMean < highMean - 0.15,
      `turf blade/thatch AO contrast lost: highMean=${highMean} lowMean=${lowMean}`,
    );
  }
  checkAuthoredRoughness('dirt_texture');
  checkAuthoredRoughness('block_oak_planks');
  checkAuthoredRoughness('arch_iron_texture');
  const glass = checkAuthoredRoughness('arch_glass_texture').baked;
  assert.ok(Math.min(...glass.ao) > 0.9);
  assert.ok(glass.ao.reduce((s, v) => s + v, 0) / glass.ao.length > 0.98);

  // Generic procedural-field controls (material-independent physical invariants).

  const bakeField = (
    size: 16 | 32 | 64 | 128,
    relief: number,
    fn: (u: number, v: number) => number,
    aoStrength = 1,
  ) =>
    bakeProceduralSurface(
      size,
      0,
      'surface',
      relief,
      (u, v) => ({ rgb: [0.5, 0.5, 0.5], height: fn(u, v), roughness: 0.82 }),
      aoStrength,
    );
  // Roughness clamping on out-of-range inputs and exact matte passthrough at height = 1.
  const clamped = bakeProceduralSurface(16, 0, 'surface', 0.05, (u) => ({
    rgb: [0.5, 0.5, 0.5],
    height: 1,
    roughness: u < 0.25 ? -0.2 : u > 0.75 ? 1.5 : 0.82,
  }));
  assert.equal(clamped.roughness[0], 0);
  assert.ok(Math.abs(clamped.roughness[8]! - 0.82) < 1e-6);
  assert.equal(clamped.roughness[15], 1);

  // Flat surface, zero relief, and zero aoStrength stay identically neutral at 1.
  const flat = bakeField(128, 0.05, () => 0.5);
  assert.ok(flat.ao.every((v) => v === 1));
  const grooveFn = (u: number) => (Math.abs(u - 0.5) < 1 / 128 ? 0 : 1);
  assert.ok(bakeField(128, 0, grooveFn).ao.every((v) => v === 1));
  assert.ok(bakeField(128, 0.05, grooveFn, 0).ao.every((v) => v === 1));

  // Linear ramp interior away from the periodic wrap seam stays neutral (no blanket slope darkening).
  const ramp = bakeField(128, 0.05, (u) => u);
  for (let x = 10; x <= 117; x++) assert.equal(ramp.ao[64 * 128 + x], 1);

  // Narrow groove, broad circular recess, wide trough, and raised ridge.
  const narrow = bakeField(128, 0.05, grooveFn);
  assert.ok(narrow.ao[64 * 128 + 64]! < 0.5);
  const recessFn = (u: number, v: number) => {
    const d = Math.hypot(u - 0.5, v - 0.5);
    return d < 5 / 128 ? 0 : d < 9 / 128 ? (d - 5 / 128) / (4 / 128) : 1;
  };
  const broad = bakeField(128, 0.05, recessFn);
  const broadDeep = bakeField(128, 0.1, recessFn);
  assert.ok(broad.ao[64 * 128 + 64]! < 0.65);
  assert.ok(broadDeep.ao[64 * 128 + 64]! < broad.ao[64 * 128 + 64]!);
  const trough = bakeField(128, 0.05, (u) => (Math.abs(u - 0.5) < 6 / 128 ? 0 : 1));
  assert.ok(trough.ao[64 * 128 + 64]! < 0.85);
  const ridge = bakeField(128, 0.05, (u) => (Math.abs(u - 0.5) < 2 / 128 ? 1 : 0));
  assert.equal(ridge.ao[64 * 128 + 64], 1);

  // Resolution scaling keeps multiscale recess AO consistent and bounded without double counting.
  const centeredRecess = (sz: 16 | 32 | 64 | 128) => {
    const c0 = ((sz >> 1) + 0.5) / sz;
    return bakeField(sz, 0.05, (u, v) => {
      const d = Math.hypot(u - c0, v - c0);
      return d < 5 / 128 ? 0 : d < 9 / 128 ? (d - 5 / 128) / (4 / 128) : 1;
    });
  };
  const recess128 = centeredRecess(128);
  const recess64 = centeredRecess(64);
  assert.ok(recess64.ao.every((v) => v >= 0.35 && v <= 1));
  assert.ok(Math.abs(recess64.ao[32 * 64 + 32]! - recess128.ao[64 * 128 + 64]!) < 0.01);
  for (const sz of [16, 32] as const) {
    const scaled = centeredRecess(sz);
    assert.ok(scaled.ao.every((v) => v >= 0.35 && v <= 1));
    assert.ok(scaled.ao[(sz >> 1) * sz + (sz >> 1)]! < 0.7);
  }

  // Wrapped seams (cyclic shift equivariance) and 90-degree rotational isotropy (no directional light).
  const n = 64;
  const wrap01 = (t: number) => t - Math.floor(t);
  const asymFn = (u: number, v: number) => {
    const wu = wrap01(u);
    const wv = wrap01(v);
    return Math.hypot(wu - 0.02, wv - 0.98) < 0.08
      ? 0
      : wu > 0.4 && wu < 0.48 && wv > 0.2 && wv < 0.7
        ? 0.2
        : 1;
  };
  const baseAsym = bakeField(n, 0.05, asymFn);
  const sx = 17;
  const sy = 29;
  const shiftedAsym = bakeField(n, 0.05, (u, v) => asymFn(u - sx / n, v - sy / n));
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      assert.equal(shiftedAsym.ao[((y + sy) % n) * n + ((x + sx) % n)], baseAsym.ao[y * n + x]);
    }
  }
  const rotAsym = bakeField(n, 0.05, (u, v) => asymFn(v, 1 - u));
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const a = baseAsym.ao[y * n + x]!;
      const b = rotAsym.ao[x * n + (n - 1 - y)]!;
      assert.ok(Math.abs(a - b) < 1e-6);
    }
  }
  // Degenerate sizes stay finite and neutral at smallest tile size.
  const smallest = bakeField(16, 0.05, () => 0.3);
  assert.ok(smallest.ao.every((v) => Number.isFinite(v) && v === 1));
  // Real rasterSurfaceAtlas preserves authored bricks roughness in ORMH G channel.
  const brickRecipe = findRecipe('block_bricks');
  assert.ok(brickRecipe.roughness.base > 0.6);
  const brick = testSurfaceCatalog.surfaces.find((e) => e.value.tiles.includes('bricks'))!;
  assert.ok(brick.recipe.schema === 'surface_texture');
  const mr128 = rasterSurfaceAtlas([brick]).mr;
  let minBrickR = 1;
  for (let i = 1; i < mr128.length; i += 4) minBrickR = Math.min(minBrickR, mr128[i]! / 255);
  assert.ok(minBrickR >= 0.45, `bricks atlas roughness dropped to ${minBrickR}`);

  // Shared bindings must retain their own physical response in both atlas layouts.
  for (const size of [16, 128] as const) {
    for (const [relief, slope_strength, roughness] of [
      [0, 1, 0],
      [0.006, 0, 0.01],
      [0.006, 2, 0.02],
    ] as const) {
      const record: typeof brick = {
        ...brick,
        recipe: { ...brick.recipe, value: { ...brick.recipe.value, size, relief, slope_strength } },
        value: { ...brick.value, roughness, flags: { ...brick.value.flags, wet: true } },
      };
      const world = rasterSurfaceAtlas([record]);
      const atlas = buildStructureTileTextures(
        [{ layer: 'opaque', tileId: 'bricks' }],
        { ...testSurfaceCatalog, surfaces: [record] },
        DEFAULT_ASHFOX_SETTINGS.blocks,
      ).struct_opaque_bricks!.pbr!;
      assert.equal(atlas.pomDepthM, relief);
      const { mr, normal: normals } = world;
      assert.deepEqual(normals, atlas.normal!.rgba);
      assert.deepEqual(mr, atlas.metallicRoughness!.rgba);
      // Recover the X slope independently from quantized metre heights.
      for (let y = 1; y < size - 1; y++)
        for (let x = 1; x < size - 1; x++) {
          const i = 4 * (y * size + x);
          const dx = (row: number) => mr[i + row + 7]! - mr[i + row - 1]!;
          const slope =
            ((dx(-4 * size) + 2 * dx(0) + dx(4 * size)) * relief * size * slope_strength) /
            (8 * 255);
          assert.ok(Math.abs((normals[i]! - 127.5) / (normals[i + 2]! - 127.5) + slope) < 0.012);
        }
      assert.ok(mr.every((v, i) => i % 4 !== 1 || v === Math.round(roughness * 255)));
      assert.equal(
        normals.some((v, i) => i % 4 < 2 && v !== 128),
        relief * slope_strength > 0,
      );
    }
  }
}

registerTest(
  (async () => {
    await Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
    const glb = buildStructureGlbBytes(product);
    assert.deepEqual(glb, buildStructureGlbBytes(product));
    checkGlb(glb, true);

    const extractFn = (name: string) => {
      const start = pomFragShader.search(new RegExp(`(?:float|vec[234])\\s+${name}\\s*\\(`));
      assert.ok(start >= 0, `missing ${name}`);
      let depth = 0;
      let i = pomFragShader.indexOf('{', start);
      for (; i < pomFragShader.length; i++) {
        if (pomFragShader[i] === '{') depth++;
        else if (pomFragShader[i] === '}' && --depth === 0)
          return pomFragShader.slice(start, i + 1);
      }
      throw new Error(`unclosed ${name}`);
    };
    const pomGlsl = [
      '#define ASHFOX_POM_SHADOW_STEPS 4',
      'const float uAshfoxSunElevation = 1.0;',
      emitGlslCore('noise', 'surface', 'terrainCrevice', 'terrainPom'),
      extractFn('ashfoxAtlasBounds'),
      extractFn('ashfoxAtlasEdgeFade'),
      'float ashfoxPomFetch(vec2 uv, float layer) { return uv.x > 0.5 ? 1.0 : 0.0; }',
      extractFn('ashfoxPomDirectionalVis'),
      extractFn('ashfoxPomSun'),
    ].join('\n');

    const probes: string[] = [];
    for (const tile of [-3, 0, 2]) {
      const uv = [tile + 0.5, 0.5 - tile];
      const raw = [0, 0, 1, 1];
      probes.push(`ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})`);
      probes.push(
        `vec4(ashfoxAtlasEdgeFade(vec2(${gf(tile + 0.5)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), ashfoxAtlasEdgeFade(vec2(${gf(tile)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), ashfoxAtlasEdgeFade(vec2(${gf(tile + 1.5 / 16)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), 0.0)`,
      );
      probes.push(
        `vec4(ashfoxPomClamp(${gv(uv)}, vec2(-0.25, 0.0), 0.125, ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})), ashfoxPomClamp(${gv(uv)}, vec2(0.25, 0.0), 0.125, ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})))`,
      );
    }
    const [rows] = await runWebgl2Probes([
      { label: 'atlas-pom', glsl: pomGlsl, main: probeSwitch(probes), count: probes.length },
    ]);
    [-3, 0, 2].forEach((tile, i) => {
      assert.deepEqual([...rows![i * 3]!], [tile, -tile || 0, tile + 1, 1 - tile]);
      assert.deepEqual(rows![i * 3 + 1]!.slice(0, 3), [1, 0, 0.5]);
      assert.ok(Math.abs(rows![i * 3 + 2]![0] - (tile + 0.5 - 0.125)) < 1e-5);
      assert.ok(Math.abs(rows![i * 3 + 2]![2] - (tile + 0.5 + 0.125)) < 1e-5);
    });
    console.log('atlasbounds: GLB meshopt & real WebGL2 POM bounds verified');
  })(),
);

// W1-B: 512px resolution limits, PBR PNG pack round-trip, validation, guttered mip bleed, native detail.
{
  assert.deepEqual(
    [64, 65, 67, 72].map((n) => terrainAtlasSpec(512, n).height),
    [4096, 4608, 4608, 4608],
  );
  assert.throws(() => terrainAtlasSpec(512, 73), /4608/);
  assert.throws(() => checkTerrainAtlasGrid(4608, 4608, 9, 9, 512, 72));
  assert.throws(() => checkTerrainAtlasGrid(4096, 4608, 8, 9, 512, 73));
  const atlas67 = new Uint8Array(4096 * 4608 * 4);
  atlas67.set([0xde, 0xad, 0xbe, 0xef], (8 * 512 * 4096 + 2 * 512) * 4);
  const sliced67 = sliceAtlasToArrayBuffer(atlas67, 4096, 4608, 8, 512, 67);
  assert.deepEqual(
    [...sliced67.subarray(66 * 1048576, 66 * 1048576 + 4)],
    [0xde, 0xad, 0xbe, 0xef],
  );
  const mkPng = (
    w: number,
    h: number,
    fn: (x: number, y: number) => [number, number, number, number],
  ) => {
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1)
      for (let x = 0; x < w; x += 1) data.set(fn(x, y), (y * w + x) * 4);
    return encodeAtlasPng(w, h, data);
  };
  const withSrgb = (png: Uint8Array) => {
    const chunk = new Uint8Array(13);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, 1);
    chunk.set([115, 82, 71, 66, 0], 4);
    view.setUint32(9, crc32(chunk, 4, 9));
    const out = new Uint8Array(png.length + chunk.length);
    out.set(png.subarray(0, 33), 0);
    out.set(chunk, 33);
    out.set(png.subarray(33), 33 + chunk.length);
    return out;
  };
  const alb = mkPng(16, 16, () => [180, 90, 60, 255]);
  const nrm = mkPng(16, 16, () => [128, 180, 240, 255]);
  const hgt = mkPng(16, 16, (x, y) => {
    const v = x >= 6 && x <= 9 && y >= 6 && y <= 9 ? 40 : 210;
    return [v, v, v, 255];
  });
  const orm = mkPng(16, 16, () => [200, 120, 64, 255]);
  const maps = { albedo: alb, normal: nrm, height: hgt, orm };
  const resolved = resolvePbrMapPack(maps, 16, 0.04);
  assert.equal(resolved.rgba[0], 180);
  assert.ok(
    resolved.basinPotential.some((v) => v > 0.2) &&
      resolved.basinPotential[7 * 16 + 7]! > 0.2 &&
      resolved.basinPotential[0]! === 0,
    'basin derived from authored height',
  );
  for (const inverted of [false, true]) {
    const height = mkPng(16, 16, (x) => [Math.floor((inverted ? 15 - x : x) / 4) * 80, 0, 0, 255]);
    const { basinPotential: lows } = resolvePbrMapPack({ ...maps, height }, 16, 0.04);
    const [deep, shallow, crown] = (inverted ? [15, 11, 0] : [0, 4, 15]).map((i) => lows[i]!);
    assert.ok(deep > shallow && shallow > 0 && crown === 0);
  }
  assert.ok(resolved.normals![1]! > 0.2, '+Y tangent normal preserved');
  assert.throws(
    () => resolvePbrMapPack({ ...maps, normal: new Uint8Array([1, 2, 3]) }, 16, 0.04),
    PbrPackValidationError,
  );
  assert.throws(
    () => resolvePbrMapPack({ ...maps, orm: mkPng(8, 8, () => [200, 120, 0, 255]) }, 16, 0.04),
    /dimension/,
  );
  assert.throws(() => resolvePbrMapPack({ ...maps, normal: withSrgb(nrm) }, 16, 0.04), /linear/);
  assert.throws(() => resolvePbrMapPack({ ...maps, height: withSrgb(hgt) }, 16, 0.04), /linear/);
  assert.throws(() => resolvePbrMapPack({ ...maps, orm: withSrgb(orm) }, 16, 0.04), /linear/);
  assert.throws(
    () =>
      resolvePbrMapPack({ ...maps, normal: mkPng(16, 16, () => [128, 128, 10, 255]) }, 16, 0.04),
    /\+Z/,
  );
  const standard = testSurfaceCatalog.surfaces.find((e) => e.value.tiles.includes('cobble_road'))!;
  assert.ok(standard.recipe.schema === 'surface_texture');
  const baseRec = {
    ...standard,
    recipe: {
      ...standard.recipe,
      value: { ...standard.recipe.value, size: 16 as const },
    },
  };
  const pbrRec = {
    ...baseRec,
    id: 'pbr_test',
    value: { ...baseRec.value, roughness: undefined, metallic: undefined },
    pbrMaps: {
      paths: { albedo: 'a.png', normal: 'n.png', height: 'h.png', orm: 'o.png' },
      bytes: maps,
      digests: { albedo: '1', normal: '2', height: '3', orm: '4' },
    },
  };
  const a1 = rasterSurfaceAtlas([baseRec, pbrRec]);
  const a2 = rasterSurfaceAtlas([baseRec, pbrRec]);
  assert.deepEqual(a1.base, a2.base, 'deterministic surface atlas');
  const s2 = a1.spec;
  const ox = (1 % s2.cols) * s2.tilePx + 7;
  const oy = Math.floor(1 / s2.cols) * s2.tilePx + 7;
  const idx = (oy * s2.width + ox) * 4;
  assert.deepEqual([a1.mr[idx], a1.mr[idx + 1], a1.mr[idx + 2]], [200, 120, 64]);
  const eIdx =
    ((((1 / s2.cols) | 0) * s2.tilePx + 6) * s2.width + (1 % s2.cols) * s2.tilePx + 6) * 4;
  assert.ok(a1.mr[idx + 3]! < 60 && a1.normal[eIdx + 3]! > 50);
  const cobbleRec = baseRec.recipe.value;
  const b256 = bakePbrSurfaceTile(cobbleRec, 256);
  const b512 = bakePbrSurfaceTile(cobbleRec, 512);
  let e512 = 0;
  let eUp = 0;
  for (let y = 0; y < 512; y += 2) {
    for (let x = 0; x < 511; x += 1) {
      e512 += Math.abs(b512.height[y * 512 + x + 1]! - b512.height[y * 512 + x]!);
      const u0 = Math.floor(x / 2);
      const u1 = Math.min(255, Math.floor((x + 1) / 2));
      eUp += Math.abs(b256.height[(y >> 1) * 256 + u1]! - b256.height[(y >> 1) * 256 + u0]!);
    }
  }
  assert.ok(e512 > eUp * 1.01, `expected native 512px detail > upscaled 256px: ${e512} vs ${eUp}`);
  assert.deepEqual(bakePbrSurfaceTile(cobbleRec, 512).height, b512.height, '512px deterministic');
  // The first ramp stop is the joint, on warm clay too, and a cobble keeps one at 32 texels.
  const bricks = testSurfaceCatalog.surfaces.find((e) => e.recipe.id === 'block_bricks')!.recipe;
  for (const rec of [bricks.value as typeof cobbleRec, cobbleRec]) {
    const { rgba } = bakePbrSurfaceTile({ ...rec, ramp: ['#202080', '#c08070', '#c08070'] }, 32);
    assert.ok(rgba.filter((v, i) => i % 4 === 2 && v > rgba[i - 2]!).length > 100, 'joint');
  }
  // #3226: per-texel metallic masks across equal-mean swap, gutters, resampling, overrides, compact procedural tiles.
  const sA = mkPng(16, 16, (x) => [200, 120, x < 8 ? 0 : 255, 255]);
  const sB = mkPng(16, 16, (x) => [200, 120, x < 8 ? 255 : 0, 255]);
  const mkS = (id: string, orm: Uint8Array, metallic?: number) => ({
    ...pbrRec,
    id,
    value: { ...pbrRec.value, metallic },
    pbrMaps: {
      ...pbrRec.pbrMaps,
      bytes: { ...maps, orm },
      digests: { ...pbrRec.pbrMaps.digests, orm: id },
    },
  });
  const mAt = rasterSurfaceAtlas([
    mkS('sa', sA),
    mkS('sb', sB),
    mkS('s0', sA, 0),
    mkS('sH', sA, 0.5),
  ]);
  const ms = mAt.spec;
  const sp = (slot: number, sx: number) =>
    ((Math.floor(slot / ms.cols) * ms.tilePx + 6) * ms.width + (slot % ms.cols) * ms.tilePx + sx) *
    4;
  for (const [slot, sx, want] of [
    [0, 3, 0],
    [0, 11, 255],
    [1, 3, 255],
    [1, 11, 0],
    [2, 11, 0],
    [3, 3, 128],
  ] as const) {
    assert.equal(mAt.mr[sp(slot, sx) + 2], want, `slot ${slot} sx=${sx}`);
  }
  const [p0, p1] = [sp(0, 3), sp(1, 3)];
  assert.deepEqual(
    [mAt.mr[p0], mAt.mr[p0 + 1], mAt.mr[p0 + 3]],
    [mAt.mr[p1], mAt.mr[p1 + 1], mAt.mr[p1 + 3]],
  );
  assert.deepEqual(mAt.base.subarray(p0, p0 + 4), mAt.base.subarray(p1, p1 + 4));
  assert.deepEqual(mAt.normal.subarray(p0, p0 + 4), mAt.normal.subarray(p1, p1 + 4));
  const rs = rasterSurfaceAtlas([
    {
      ...mkS('rs', sA),
      recipe: {
        ...baseRec.recipe,
        value: { ...baseRec.recipe.value, size: 32 as const },
      },
    },
  ]);
  assert.deepEqual(
    [rs.mr[(16 * rs.spec.width + 8) * 4 + 2], rs.mr[(16 * rs.spec.width + 24) * 4 + 2]],
    [0, 255],
  );
  assert.ok(
    rs.mr[(16 * rs.spec.width + 15) * 4 + 2]! > 0 &&
      rs.mr[(16 * rs.spec.width + 15) * 4 + 2]! < 255,
  );
  const mixed = rasterSurfaceAtlas([mkS('stripe', sA), standard]);
  assert.deepEqual(
    [0, 8, 16, 24, 112, 120].map((x) => mixed.mr[x * 4 + 2]),
    [0, 255, 0, 255, 0, 255],
  );
  assert.equal(mixed.mr[128 * mixed.spec.width * 4 + 2], 0);
  assert.equal(b256.metallicMap, undefined);
  // Shared tile-key reuse retains source across slots until last write; wrapIdx boundaries; unique PNG round-trip.
  const shared = [
    {
      ...pbrRec,
      id: 'sh0',
      value: { ...pbrRec.value, metallic: 0 },
      pbrMaps: { ...pbrRec.pbrMaps, bytes: { ...maps, orm: sA } },
    },
    {
      ...pbrRec,
      id: 'sh1',
      value: { ...pbrRec.value, metallic: undefined },
      pbrMaps: { ...pbrRec.pbrMaps, bytes: { ...maps, orm: sA } },
    },
    {
      ...pbrRec,
      id: 'sh2',
      value: { ...pbrRec.value, metallic: 0.5 },
      pbrMaps: { ...pbrRec.pbrMaps, bytes: { ...maps, orm: sA } },
    },
  ];
  const shAtlas = rasterSurfaceAtlas(shared);
  const shS = shAtlas.spec;
  assert.equal(shAtlas.mr[(6 * shS.width + 12) * 4 + 2], 0);
  const sh1Row = Math.floor(1 / shS.cols) * shS.tilePx + 6;
  const sh1Col = (1 % shS.cols) * shS.tilePx + 12;
  assert.equal(shAtlas.mr[(sh1Row * shS.width + sh1Col) * 4 + 2], 255);
  const sh2Row = Math.floor(2 / shS.cols) * shS.tilePx + 6;
  const sh2Col = (2 % shS.cols) * shS.tilePx + 12;
  assert.equal(shAtlas.mr[(sh2Row * shS.width + sh2Col) * 4 + 2], 128);
  assert.deepEqual(
    [-16, -1, 0, 15, 16, 31, 32].map((v) => wrapIdx(v, 16)),
    [0, 15, 0, 15, 0, 15, 0],
  );
  const uniq = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) uniq[i] = i * 3 + 1;
  assert.deepEqual(decodePngBytesRgba(encodeAtlasPng(4, 4, uniq))!.rgba, uniq);
  // #3269: native 512px leaf_cluster bakes across oak + blossom accent and 512 atlas slot invariants.
  const leafEntries = (['crown_oak', 'crown_sakura'] as const).map((id) => {
    const entry = testSurfaceCatalog.surfaces.find((e) => e.recipe.id === id);
    assert.ok(entry && entry.recipe.schema === 'leaf_cluster', `missing ${id}`);
    return {
      ...entry,
      recipe: {
        ...entry.recipe,
        value: { ...entry.recipe.value, size: 512 as const },
      },
    };
  });
  const lAtlas = rasterSurfaceAtlas(leafEntries);
  const lSpec = lAtlas.spec;
  assert.deepEqual([lSpec.width, lSpec.height], [512, 1024]);
  leafEntries.forEach((entry, slot) => {
    assert.ok(entry.recipe.schema === 'leaf_cluster');
    const rec = entry.recipe.value;
    const l256 = bakePbrSurfaceTile(rec, 256);
    const l512 = bakePbrSurfaceTile(rec, 512);
    const n2 = 512 * 512;
    assert.equal(l512.size, 512);
    assert.deepEqual(
      [
        l512.rgba.length,
        l512.height.length,
        l512.ao.length,
        l512.roughness.length,
        l512.basinPotential.length,
        l512.normals!.length,
        l512.regions.length,
      ],
      [n2 * 4, n2, n2, n2, n2, n2 * 3, n2],
    );
    assert.ok(
      [l512.height, l512.ao, l512.roughness, l512.normals!].every((a) =>
        a.every((v) => Number.isFinite(v)),
      ),
    );
    assert.deepEqual(bakePbrSurfaceTile(rec, 512).rgba, l512.rgba);
    assert.deepEqual(l256.rgba, bakeLeafCluster(rec, 256).rgba);
    const ox = (slot % lSpec.cols) * lSpec.tilePx;
    const oy = Math.floor(slot / lSpec.cols) * lSpec.tilePx;
    const px = (sx: number, sy: number) => ((oy + sy) * lSpec.width + ox + sx) * 4;
    let subBlockVar = 0;
    for (let y = 0; y < 512; y += 2) {
      for (let x = 0; x < 512; x += 2) {
        const a = px(x, y);
        const b = px(x + 1, y);
        const c = px(x, y + 1);
        if (
          lAtlas.base[a + 3] !== lAtlas.base[b + 3] ||
          lAtlas.base[a + 3] !== lAtlas.base[c + 3] ||
          lAtlas.base[a] !== lAtlas.base[b]
        ) {
          subBlockVar += 1;
        }
      }
    }
    assert.ok(subBlockVar > 1000, `${entry.recipe.id} 512px lacks sub-2x2 detail (${subBlockVar})`);
  });
  // #3411: procedural atlas source identity includes the resolved pigment across orders, gutters, and overrides.
  const tBase = testSurfaceCatalog.surfaces.find(
    (e) => e.recipe.id === 'arch_deepslate_tile_texture',
  )!;
  assert.ok(tBase && tBase.recipe.schema === 'surface_texture');
  const tPx = 128 as const;
  const baseRecipe = tBase.recipe;
  const tRec = baseRecipe.value;
  const recipeFor = (material: string) => ({
    ...tRec,
    pigment: testSurfaceCatalog.surfaces.find((r) => r.family.id === material)!.recipe.value
      .pigment,
  });
  const mkT = (id: string, material: string, over?: { roughness?: number; metallic?: number }) => ({
    ...tBase,
    id,
    recipe: { ...baseRecipe, value: recipeFor(material) },
    value: { ...tBase.value, material, ...over },
  });
  const [cer, stn] = [mkT('t_cer', 'brick'), mkT('t_stn', 'stone')];
  const cerOv = mkT('t_cer_ov', 'brick', { roughness: 0.25, metallic: 0.5 });
  const bakeRef = (mat: string) => {
    const s = bakePbrSurfaceTile(recipeFor(mat), tPx, DEFAULT_ASHFOX_SETTINGS.blocks, false);
    const n = tileSurfaceNormals(s);
    const [mr, norm] = [new Uint8Array(tPx * tPx * 4), new Uint8Array(tPx * tPx * 4)];
    const invR = 1 / tRec.relief;
    const met = Math.round(Math.max(0, Math.min(1, tRec.metallic)) * 255);
    const u = (v: number) => Math.round((v * 0.5 + 0.5) * 255);
    for (let i = 0; i < tPx * tPx; i += 1) {
      const [o, o3] = [i * 4, i * 3];
      mr.set(
        [
          Math.round(s.ao[i]! * 255),
          Math.round(s.roughness[i]! * 255),
          met,
          Math.round(s.height[i]! * invR * 255),
        ],
        o,
      );
      norm.set(
        [u(n[o3]!), u(n[o3 + 1]!), u(n[o3 + 2]!), Math.round(s.basinPotential![i]! * 255)],
        o,
      );
    }
    return [s.rgba, mr, norm] as const;
  };
  const refs = new Map([
    ['brick', bakeRef('brick')],
    ['stone', bakeRef('stone')],
  ]);
  for (let ch = 0; ch < 3; ch += 1)
    assert.notDeepEqual(refs.get('brick')![ch], refs.get('stone')![ch]);
  for (const recs of [
    [cer, stn],
    [stn, cer],
    [cer, cer, cerOv, stn],
  ]) {
    const at = rasterSurfaceAtlas(recs);
    const { spec } = at;
    const imgs = [at.base, at.mr, at.normal];
    recs.forEach((r, slot) => {
      const ox = (slot % spec.cols) * spec.tilePx;
      const oy = Math.floor(slot / spec.cols) * spec.tilePx;
      for (let ch = 0; ch < 3; ch += 1) {
        const [img, want] = [imgs[ch]!, refs.get(r.value.material)![ch]!];
        const ov = ch === 1 && r === cerOv ? [64, 128] : undefined;
        for (let y = 0; y < tPx; y += 1) {
          for (let x = 0; x < tPx; x += 1) {
            const [d, s] = [((oy + y) * spec.width + ox + x) * 4, (y * tPx + x) * 4];
            assert.equal(img[d], want[s]);
            assert.equal(img[d + 1], ov ? ov[0] : want[s + 1]);
            assert.equal(img[d + 2], ov ? ov[1] : want[s + 2]);
            assert.equal(img[d + 3], want[s + 3]);
          }
        }
      }
    });
  }
  // Both bindings bake at the recipe grid. All three delivered channels align.
  const pair = [
    stn,
    { ...stn, value: { ...stn.value, flags: { ...stn.value.flags, architecture: false } } },
  ];
  const pairAtlas = rasterSurfaceAtlas(pair);
  assert.deepEqual([pairAtlas.spec.width, pairAtlas.spec.height], [128, 256]);
  for (const rgba of [pairAtlas.base, pairAtlas.mr, pairAtlas.normal]) {
    assert.deepEqual(rgba.subarray(0, rgba.length / 2), rgba.subarray(rgba.length / 2));
  }
  const pmCer = { ...pbrRec, id: 'pm_cer', value: { ...pbrRec.value, material: 'brick' } };
  const pmStn = { ...pbrRec, id: 'pm_stn', value: { ...pbrRec.value, material: 'stone' } };
  assert.deepEqual(
    rasterSurfaceAtlas([pmCer, pmStn]),
    rasterSurfaceAtlas([pmCer, { ...pmCer, id: 'pm_cer2' }]),
  );
  // Single and packed structure atlases honor metric relief_depth over recipe relief.
  const rdRows = [
    ['rd_low', 0.006],
    ['rd_hi', 0.04],
    ['rd_z', 0],
    ['rd_u', tRec.relief],
  ] as const;
  const rdRecs = rdRows.map(([t, rd]) => ({
    ...tBase,
    id: t,
    value: {
      ...tBase.value,
      tiles: [t],
      material: 'stone',
      relief_depth: t === 'rd_u' ? undefined : rd,
    },
  }));
  const rdB = DEFAULT_ASHFOX_SETTINGS.blocks;
  const rdCat = { ...testSurfaceCatalog, surfaces: [...testSurfaceCatalog.surfaces, ...rdRecs] };
  const rdRef = new Map<string, { s: ReturnType<typeof bakePbrSurfaceTile>; n: Float32Array }>(
    rdRows.map(([t, eff]) => {
      const s = bakePbrSurfaceTile({ ...tRec, relief: eff }, tPx, rdB, false);
      return [t, { s, n: tileSurfaceNormals(s) }] as const;
    }),
  );
  type Buf = ArrayLike<number>;
  const u8 = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const chkRd = (mr: Buf, nr: Buf, w: number, ox: number, oy: number, pom: number, t: string) => {
    const { s, n } = rdRef.get(t)!;
    const step = pom / 255 + 1e-6;
    const relief = rdRows.find((r) => r[0] === t)![1];
    for (let y = 0; y < tPx; y += 1)
      for (let x = 0; x < tPx; x += 1) {
        const [p, d] = [y * tPx + x, ((oy + y) * w + ox + x) * 4];
        assert.equal(mr[d], u8(s.ao[p]! * 255));
        assert.ok(Math.abs((1 - mr[d + 3]! / 255) * pom - (relief - s.height[p]!)) <= step);
        for (let k = 0; k < 3; k += 1)
          assert.equal(nr[d + k], u8((n[p * 3 + k]! * 0.5 + 0.5) * 255));
      }
  };
  const sCache = new Map();
  const sReqs = rdRows.map(([tileId]) => ({ layer: 'opaque' as const, tileId }));
  for (const reqs of [sReqs, [...sReqs].reverse(), sReqs]) {
    const sTex = buildStructureTileTextures(reqs, rdCat, rdB, sCache);
    for (const [t, d] of rdRows) {
      const a = sTex[structureTileTextureId('opaque', t)]!;
      assert.equal(a.pbr!.pomDepthM, d);
      assert.equal(a.surfaceTiles![0]!.layer.reliefDepthM, d);
      chkRd(a.pbr!.metallicRoughness!.rgba, a.pbr!.normal!.rgba, tPx, 0, 0, d, t);
    }
  }
  const sortN = (xs: number[]) => [...xs].sort((x, y) => x - y);
  for (const [tiles, pom] of [
    [['rd_low', 'rd_hi'], 0.04],
    [['rd_hi', 'rd_low'], 0.04],
    [['rd_low', 'rd_hi'], 0.04],
    [['rd_z', 'rd_u'], tRec.relief],
  ] as const) {
    const pAt = buildPackedStructureAtlases(
      tiles.map((tileId) => ({ layer: 'opaque' as const, tileId })),
      rdCat,
      rdB,
    );
    const a = pAt.textures['struct_atlas_opaque']!;
    assert.equal(a.pbr!.pomDepthM, pom);
    const want = tiles.map((t) => rdRows.find((r) => r[0] === t)![1]);
    assert.deepEqual(sortN(a.surfaceTiles!.map((st) => st.layer.reliefDepthM!)), sortN(want));
    for (const t of tiles) {
      const r = pAt.rects.get(tileLayerKey('opaque', t))!;
      const [mr, nr] = [a.pbr!.metallicRoughness!.rgba, a.pbr!.normal!.rgba];
      chkRd(mr, nr, a.width, Math.round(r.u0 * a.width), Math.round(r.v0 * a.height), pom, t);
    }
  }
  {
    const pair = [rdRecs[0]!, rdRecs[1]!];
    const at = rasterSurfaceAtlas(pair);
    const sp2 = at.spec;
    pair.forEach((_, i) =>
      chkRd(
        at.mr,
        at.normal,
        sp2.width,
        (i % sp2.cols) * sp2.tilePx,
        Math.floor(i / sp2.cols) * sp2.tilePx,
        rdRows[i]![1],
        rdRows[i]![0],
      ),
    );
  }
  // #3428: resolved PBR maps (digest identity, channels, overrides) and leaf relief.
  const c = (r: number, g: number, b: number) => mkPng(16, 16, () => [r, g, b, 255]);
  const [a3, n3, h3, o3] = [c(255, 0, 0), c(128, 128, 255), c(64, 64, 64), c(255, 120, 40)];
  const mb = { albedo: a3, normal: n3, height: h3, orm: o3 };
  const rowsP = [
    [mb, ['1', '1', '1', '1']],
    [{ ...mb, albedo: c(0, 255, 0) }, ['2', '1', '1', '1']],
    [{ ...mb, normal: c(128, 200, 236) }, ['1', '2', '1', '1']],
    [{ ...mb, height: c(192, 192, 192) }, ['1', '1', '2', '1']],
    [{ ...mb, orm: c(200, 80, 180) }, ['1', '1', '1', '2']],
    [mb, ['1', '1', '1', '1'], 0.01, 0.5],
  ] as const;
  const r3 = rowsP.map(([bytes, d, roughness, metallic]) => ({
    ...pbrRec,
    id: 'pm_3428',
    value: { ...pbrRec.value, tiles: ['pm_3428'], relief_depth: 0.04, roughness, metallic },
    pbrMaps: {
      paths: pbrRec.pbrMaps.paths,
      bytes,
      digests: { albedo: d[0], normal: d[1], height: d[2], orm: d[3] },
    },
  }));
  const c3 = (r: (typeof r3)[number]) => ({ ...testSurfaceCatalog, surfaces: [r] });
  assert.equal(new Set(r3.slice(0, 5).map((r) => tileIdentity(c3(r), 'pm_3428'))).size, 5);
  const [s3, p3] = [buildStructureTileTextures, buildPackedStructureAtlases];
  const k3 = [{ layer: 'opaque' as const, tileId: 'pm_3428' }];
  for (const r of [...r3, ...[...r3].reverse()]) {
    const [cat, ref] = [c3(r), resolvePbrMapPack(r.pbrMaps.bytes, r.recipe.value.size, 0.04)];
    const rB = u8((r.value.roughness ?? ref.roughness[0]!) * 255);
    const mB = r.value.metallic !== undefined ? u8(r.value.metallic * 255) : ref.metallicMap![0]!;
    const mn = tileMeanSrgb('pm_3428', cat, rdB)!;
    assert.ok(mn.every((v, j) => Math.abs(v - ref.rgba[j]! / 255) < 0.01));
    const [sA, pk] = [s3(k3, cat, rdB)['struct_opaque_pm_3428']!.pbr!, p3(k3, cat, rdB)];
    const [pA, pR] = [pk.textures['struct_atlas_opaque']!, pk.rects.get('opaque:pm_3428')!];
    const pO = (Math.round(pR.v0 * pA.height) * pA.width + Math.round(pR.u0 * pA.width)) * 4;
    const g = rasterSurfaceAtlas([r]);
    const wN = [0, 1, 2].map((k) => u8((ref.normals![k]! * 0.5 + 0.5) * 255));
    const w = [...ref.rgba.subarray(0, 3), u8(ref.ao[0]! * 255), rB, mB, ...wN];
    for (const [bc, mr, nr, o] of [
      [sA.baseColor!.rgba, sA.metallicRoughness!.rgba, sA.normal!.rgba, 0],
      [pA.pbr!.baseColor!.rgba, pA.pbr!.metallicRoughness!.rgba, pA.pbr!.normal!.rgba, pO],
      [g.base, g.mr, g.normal, 0],
    ] as const) {
      const a = [...bc.subarray(o, o + 3), mr[o], mr[o + 1], mr[o + 2], ...nr.subarray(o, o + 3)];
      assert.deepEqual(a, w);
      assert.ok(Math.abs((mr[o + 3]! / 255) * 0.04 - ref.height[0]!) <= 0.04 / 255 + 1e-6);
    }
  }
  const oe = testSurfaceCatalog.surfaces.find((e) => e.recipe.id === 'crown_oak');
  assert.ok(oe && oe.recipe.schema === 'leaf_cluster');
  const oR = oe.recipe.value.relief;
  const lr = [
    ['lf_h', oR / 2, 0.5],
    ['lf_d', oR * 2, 2],
    ['lf_z', 0, 0],
    ['lf_u', oR, 1],
  ] as const;
  const lR = lr.map(([t, rd]) => ({
    ...oe,
    id: t,
    value: { ...oe.value, tiles: [t], relief_depth: rd },
  }));
  const [lC, lB] = [{ ...testSurfaceCatalog, surfaces: lR }, bakeLeafCluster(oe.recipe.value, tPx)];
  const lQ = lr.map(([tileId]) => ({ layer: 'cutout' as const, tileId }));
  const [lS, lP] = [s3(lQ, lC, rdB), p3(lQ, lC, rdB)];
  const lA = lP.textures['struct_atlas_cutout']!;
  const lG = rasterSurfaceAtlas(lR);
  assert.equal(lA.pbr!.pomDepthM, oR * 2);
  const dL = sortN(lA.surfaceTiles!.map((x) => x.layer.reliefDepthM!));
  assert.deepEqual(dL, [0, oR / 2, oR, oR * 2]);
  lr.forEach(([t, d, sc], j) => {
    const ct = cachedStructureTile(lC, t, rdB);
    const [sA, pR] = [lS[`struct_cutout_${t}`]!, lP.rects.get(`cutout:${t}`)!];
    assert.deepEqual([ct.rgba, ct.normals, ct.reliefDepthM], [lB.rgba, lB.normals, d]);
    assert.equal(sA.pbr!.pomDepthM, d);
    const [pX, pY] = [Math.round(pR.u0 * lA.width), Math.round(pR.v0 * lA.height)];
    const [gX, gY] = [(j % lG.spec.cols) * tPx, Math.floor(j / lG.spec.cols) * tPx];
    for (const [mr, w, ox, oy, pom] of [
      [sA.pbr!.metallicRoughness!.rgba, tPx, 0, 0, d],
      [lA.pbr!.metallicRoughness!.rgba, lA.width, pX, pY, oR * 2],
      [lG.mr, lG.spec.width, gX, gY, d],
    ] as const) {
      for (let p = 0; p < tPx * tPx; p += 1) {
        const q = ((oy + ((p / tPx) | 0)) * w + ox + (p % tPx)) * 4 + 3;
        assert.ok(
          Math.abs((1 - mr[q]! / 255) * pom - (d - lB.height[p]! * sc)) <= pom / 255 + 1e-6,
        );
      }
    }
  });
}
