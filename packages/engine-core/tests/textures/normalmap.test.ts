import assert from 'node:assert/strict';
import {
  compileDirectoryWorkspace,
  decodePngBytesRgba,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  exportStructureGltfResolved,
  openAssetProject,
  parseGlbContainer,
  rasterizeTexture,
} from '../../src';
import { computeOrthogonalTangents } from '../../src/export/targets/gltf/mesh/tangent';
import { applyCurvaturePbr, bakeChartCurvatureMask } from '../../src/textures/curvature';
import { synthesizeNormalMapRgba } from '../../src/textures/normalMap';
import { resolvePbrMapPngBytes } from '../../src/textures/pbrMaps';
import { modelSurfaceField, modelSurfaceRoughness } from '../../src/textures/surface/surfaceField';
import { registerTest } from '../support/pending';
import { loadStdLibsCached, sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<{
    issues: {
      numErrors: number;
      messages: { severity: number; message: string }[];
    };
  }>;
};

const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'normalmap_demo',
  packages: [
    {
      name: 'demo',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const compileOne = (source: string) =>
  compileDirectoryWorkspace(
    wsConfig,
    [{ path: 'assets/models/main.ashfox', source }],
    loadStdLibsCached(),
  );

interface TestGltfDoc {
  samplers?: Array<{ magFilter?: number; minFilter?: number }>;
  textures?: Array<{ sampler?: number; source?: number }>;
  images?: Array<{ bufferView?: number }>;
  materials: Array<{
    pbrMetallicRoughness?: {
      baseColorTexture?: { index: number };
      metallicRoughnessTexture?: { index: number };
    };
    normalTexture?: { index: number };
  }>;
  meshes: Array<{ primitives: Array<{ attributes: Record<string, number>; material?: number }> }>;
  accessors: Array<{ type: string }>;
  bufferViews: Array<{ byteOffset?: number; byteLength: number }>;
}

const parseGlb = (glb: Uint8Array) => {
  const parsed = parseGlbContainer<TestGltfDoc>(glb);
  assert.ok(parsed);
  return { gltf: parsed.gltf, bin: parsed.binChunk };
};

const testScharrNormalSynthesis = (): void => {
  const flat = new Float32Array(16 * 16).fill(0.5);
  assert.equal(
    synthesizeNormalMapRgba(16, 16, flat, [{ x: 0, y: 0, width: 16, height: 16, strength: 0.5 }]),
    undefined,
  );
  const sloped = new Float32Array(16 * 16).fill(0.5);
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      sloped[y * 16 + x] = x >= 8 ? 0.85 : 0.15;
    }
  }
  assert.equal(
    synthesizeNormalMapRgba(16, 16, sloped, [{ x: 0, y: 0, width: 16, height: 16, strength: 0 }]),
    undefined,
  );
  const decoded = synthesizeNormalMapRgba(16, 16, sloped, [
    { x: 0, y: 0, width: 16, height: 16, strength: 0.6 },
  ]);
  const normB = synthesizeNormalMapRgba(16, 16, sloped, [
    { x: 0, y: 0, width: 16, height: 16, strength: 0.6 },
  ]);
  assert.ok(decoded !== undefined && normB !== undefined);
  assert.deepEqual(decoded, normB, 'normal synthesis must be deterministic');
  const stepOff = (8 * 16 + 7) * 4;
  assert.ok(
    decoded.rgba[stepOff]! < 120,
    'rising height along +u tilts normal toward -u (R < 128)',
  );
  assert.ok(decoded.rgba[stepOff]! > 95, 'bounded step response');
  assert.equal(decoded.rgba[stepOff + 1], 128, 'pure horizontal step has neutral G=128');
  assert.ok(decoded.rgba[stepOff + 2]! > 128, 'tangent normal Z stays positive');
  // glTF/OpenGL Y-up: height rising toward image-up (lower rows) tilts the
  // normal toward image-down, so green must drop below 128.
  const rampUp = new Float32Array(16 * 16);
  for (let y = 0; y < 16; y += 1) rampUp.fill(1 - y / 15, y * 16, y * 16 + 16);
  const ramp = synthesizeNormalMapRgba(16, 16, rampUp, [
    { x: 0, y: 0, width: 16, height: 16, strength: 0.6 },
  ]);
  assert.ok(ramp !== undefined, 'ramp normal map must synthesize');
  const rampOff = (8 * 16 + 8) * 4;
  assert.equal(ramp.rgba[rampOff + 1], 123, 'direct 8-bit encoding of gentle image-up slope');
  assert.equal(ramp.rgba[rampOff], 128, 'pure vertical ramp has neutral R=128');
  const flatOff = (8 * 16 + 2) * 4;
  assert.deepEqual(
    [decoded.rgba[flatOff], decoded.rgba[flatOff + 1], decoded.rgba[flatOff + 2]],
    [128, 128, 255],
  );

  // Smooth wave spans > 15 levels per component in decoded PNG and stays unit-length.
  const dome = new Float32Array(64 * 64);
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      dome[y * 64 + x] =
        0.5 + 0.5 * Math.sin((Math.PI * 10 * x) / 63) * Math.sin((Math.PI * 10 * y) / 63);
    }
  }
  const domeMap = synthesizeNormalMapRgba(64, 64, dome, [
    { x: 0, y: 0, width: 64, height: 64, strength: 1 },
  ]);
  assert.ok(domeMap);
  const pngBytes = resolvePbrMapPngBytes(domeMap);
  assert.ok(pngBytes);
  const pngDecoded = decodePngBytesRgba(pngBytes);
  assert.ok(pngDecoded);
  const rLevels = new Set<number>();
  const gLevels = new Set<number>();
  for (let i = 0; i < pngDecoded.rgba.length; i += 4) {
    const r = pngDecoded.rgba[i]!;
    const g = pngDecoded.rgba[i + 1]!;
    const b = pngDecoded.rgba[i + 2]!;
    rLevels.add(r);
    gLevels.add(g);
    const len = Math.hypot((r / 255) * 2 - 1, (g / 255) * 2 - 1, (b / 255) * 2 - 1);
    assert.ok(Math.abs(len - 1) <= 0.025, `normal unit length within byte tolerance: ${len}`);
  }
  assert.ok(
    rLevels.size > 15 && gLevels.size > 15,
    `expected >15 levels, got ${rLevels.size}/${gLevels.size}`,
  );
  // Deterministic shared surfaceField outputs and bounded roughness.
  const fieldA = modelSurfaceField('brushed', 17);
  const fieldB = modelSurfaceField('brushed', 17);
  assert.equal(fieldA(0.25, 0.75), fieldB(0.25, 0.75));
  assert.ok(
    modelSurfaceRoughness(0.3, 0, 0.1) <= 0.3501 && modelSurfaceRoughness(0.3, 1, 0.1) >= 0.2499,
  );
};

const testCurvatureAndBentAo = (): void => {
  const ao = new Uint8Array(8 * 8);
  ao[3 * 8 + 3] = 2;
  const mask = bakeChartCurvatureMask(
    8,
    8,
    [{ x: 0, y: 0, width: 8, height: 8, isBoxFace: true, density: 1 }],
    ao,
  );
  assert.ok(mask.convex[0]! > 0.4, 'box border texel has convex curvature');
  assert.ok(mask.concave[3 * 8 + 3]! > 0.5, 'AO texel has concave crease weight');
  const wornPbr = applyCurvaturePbr(0.4, 255, 1, 0, 0.5);
  const creasePbr = applyCurvaturePbr(0.4, 255, 0, 1, 0.5);
  assert.ok(wornPbr.roughness < 0.4, 'convex wear reduces roughness');
  assert.ok(
    creasePbr.roughness > 0.4 && creasePbr.aoByte < 255,
    'concave crease boosts roughness and Bent-AO',
  );
};

const testOrthogonalTangents = (): void => {
  const pos = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  const nrm = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const uvs = [0, 1, 1, 1, 1, 0, 0, 0];
  const idx = [0, 1, 2, 0, 2, 3];
  const tan = computeOrthogonalTangents(pos, nrm, uvs, idx);
  assert.equal(tan.length, 16);
  for (let v = 0; v < 4; v += 1) {
    const [tx, ty, tz, tw] = [tan[v * 4]!, tan[v * 4 + 1]!, tan[v * 4 + 2]!, tan[v * 4 + 3]!];
    assert.ok(Math.abs(Math.hypot(tx, ty, tz) - 1) < 1e-5);
    assert.ok(Math.abs(tx * 0 + ty * 0 + tz * 1) < 1e-5);
    assert.ok(tw === 1 || tw === -1);
    // glTF UVs: v=0 is image-top at world +Y; bitangent cross(N,T)*w must point there.
    assert.equal(tw, 1, 'bitangent points toward image-up for Y-up normal maps');
  }
};

const modelTemplate = (surfaceBlock: string, header = ''): string => `ashfox 1
model main {
  ${header}
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
  }
  ${surfaceBlock}
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube plate { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.plate; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
}`;

const exportModel = async (source: string) => {
  const res = compileOne(source);
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (!res.ok || res.products[0]?.kind !== 'model') throw new Error('compile failed');
  const prod = res.products[0];
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) throw new Error('open failed');
  const doc = opened.project.document;
  const textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
  const bundle = await exportProductionProjectResolved(
    opened.project,
    { target: 'glb', modelPath: 'main' },
    {
      resolveBlob: async (ref) => {
        const t = textures.get(ref.key);
        return t
          ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, t)), contentType: 'image/png' }
          : null;
      },
    },
  );
  const glb = bundle.files.find((f) => f.path.endsWith('.glb'));
  assert.ok(glb && glb.kind === 'binary');
  return { prod, glb: glb.data };
};

const testZeroOverheadAndActiveNormalGltf = async (): Promise<void> => {
  const offSrc = modelTemplate(`
    resource Skin : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
    surface coat: Skin {
      material opaque { roughness = 0.35; metallic = 0.85; normal_strength = 0; }
      texture tex {
        background = bg; background_alpha = 255;
        palette { bg = #222222; steel = (#505860, #78828c, #a0aab4); }
        chart plate { layout = box; fill = steel; grain = brushed; }
      }
    }`);
  const off = await exportModel(offSrc);
  const offTex = Object.values(off.prod.model.textures)[0]!;
  assert.equal(offTex.pbr?.normal, undefined, 'normal_strength = 0 omits normal raster');
  const offParsed = parseGlb(off.glb);
  assert.equal(offParsed.gltf.materials[0]!.normalTexture, undefined);
  assert.equal(offParsed.gltf.meshes[0]!.primitives[0]!.attributes.TANGENT, undefined);

  const maps = new Set<string>();
  for (const grain of ['soft', 'fur', 'wood', 'cloth', 'brushed', 'clustered']) {
    const source = offSrc
      .replace('normal_strength = 0;', 'normal_strength = 0.5;')
      .replace('grain = brushed;', 'grain = ' + grain + ';');
    const { prod } = await exportModel(source);
    const normal = Object.values(prod.model.textures)[0]!.pbr?.normal;
    assert.ok(normal, grain);
    maps.add(Buffer.from(normal.rgba).toString('hex'));
  }
  assert.equal(maps.size, 6);
  const onSrc = modelTemplate(`
    resource Skin : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
    surface coat: Skin {
      material opaque { roughness = 0.32; metallic = 0.88; normal_strength = 0.45; edge_wear = 0.35; }
      texture tex {
        density = 2;
        background = bg; background_alpha = 255;
        palette { bg = #222222; steel = (#505860, #78828c, #a0aab4); brass = (#75531d, #bd8b34, #ebbf63); }
        stamp rivet { size = (2px, 2px); rect brass { at = (0px, 0px); size = (2px, 2px); fill = brass; } }
        chart plate { layout = box;
          fill = steel; grain = brushed;
          pattern border { paint = brass; width = 1px; edges = all; }
          face north { stamp rivet { at = (2px, 2px); protect = true; } }
        }
      }
    }`);
  {
    const on = await exportModel(onSrc);
    const onTex = Object.values(on.prod.model.textures)[0]!;
    assert.ok(onTex.pbr?.normal, 'active normal_strength emits shared normal raster');
    assert.ok(onTex.pbr?.metallicRoughness, 'active edge_wear emits shared MR+AO raster');
    const parsed = parseGlb(on.glb);
    assert.equal(parsed.gltf.meshes[0]!.primitives.length, 1, '0 extra draw calls');
    const prim = parsed.gltf.meshes[0]!.primitives[0]!;
    assert.ok(prim.attributes.TANGENT !== undefined, 'emits TANGENT attribute');
    const mat = parsed.gltf.materials[prim.material!]!;
    assert.ok(
      mat.normalTexture !== undefined && mat.pbrMetallicRoughness?.metallicRoughnessTexture,
    );
    const readGlbPng = (texIdx: number) => {
      const img = parsed.gltf.images![parsed.gltf.textures![texIdx]!.source!]!;
      const bv = parsed.gltf.bufferViews[img.bufferView!]!;
      return decodePngBytesRgba(
        parsed.bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength),
      );
    };
    const baseTexIdx = mat.pbrMetallicRoughness.baseColorTexture!.index;
    const mrTexIdx = mat.pbrMetallicRoughness.metallicRoughnessTexture.index;
    const normTexIdx = mat.normalTexture.index;
    for (const tid of [baseTexIdx, mrTexIdx, normTexIdx]) {
      const s = parsed.gltf.samplers![parsed.gltf.textures![tid]!.sampler!]!;
      assert.deepEqual([s.magFilter, s.minFilter], [9728, 9984]);
    }
    const decodedNorm = readGlbPng(normTexIdx);
    const decodedMr = readGlbPng(mrTexIdx);
    assert.ok(decodedNorm && decodedMr);
    const tanAcc = parsed.gltf.accessors[prim.attributes.TANGENT!]!;
    assert.equal(tanAcc.type, 'VEC4');
    const rep = await validator.validateBytes(on.glb);
    assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues.messages));
  }

  // Uniform single-color material retains continuous normal relief & bounded roughness with unchanged albedo.
  const flatBaseSrc = offSrc
    .replace('normal_strength = 0;', 'roughness_variation = 0.12; normal_strength = 0.5;')
    .replace('grain = brushed;', 'grain = none;');
  const flatOn = await exportModel(flatBaseSrc);
  const flatOff = await exportModel(
    flatBaseSrc.replace('normal_strength = 0.5;', 'normal_strength = 0;'),
  );
  const flatOnTex = Object.values(flatOn.prod.model.textures)[0]!;
  const flatOffTex = Object.values(flatOff.prod.model.textures)[0]!;
  assert.ok(flatOnTex.pbr?.normal, 'uniform painted color retains continuous surfaceField relief');
  assert.deepEqual(flatOnTex.raster, flatOffTex.raster, 'surfaceField PBR never repaints albedo');
  const flatOrm = flatOnTex.pbr?.metallicRoughness;
  assert.ok(flatOrm);
  for (let i = 1; i < flatOrm.rgba.length; i += 4) {
    const r = flatOrm.rgba[i]! / 255;
    assert.ok(r >= 0.28 && r <= 0.42, `roughness within authored variation bounds: ${r}`);
  }

  const bad = compileOne(offSrc.replace('normal_strength = 0;', 'normal_strength = 1.5;'));
  assert.equal(bad.ok, false);
  assert.ok(
    !bad.ok &&
      bad.diagnostics.some(
        (d) =>
          d.code === 'asset.texture.invalid-pbr' || d.message.includes('asset.texture.invalid-pbr'),
      ),
  );
};

const testStdMaterialImportsAndStructure = async (): Promise<void> => {
  const stdParamCases = [
    ['metal', 'MetalParams', ['iron_shadow', 'iron_base', 'iron_light']],
    ['stone', 'StoneParams', ['cobble_shadow', 'cobble_base', 'cobble_light']],
    ['fabric', 'FabricParams', ['linen_shadow', 'linen_base', 'linen_light']],
  ] as const;
  for (const [mod, params, ramp] of stdParamCases) {
    const stdSrc = modelTemplate(
      `resource Skin : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
      surface coat: Skin {
        material opaque {
          roughness = ${mod}.${params}.roughness;
          normal_strength = ${mod}.${params}.normal_strength;
          edge_wear = ${mod}.${params}.edge_wear;
        }
        texture atlas {
          density = 2; background = void; background_alpha = 255;
          palette { void = #282828; tone = (${mod}.${params}.${ramp[0]}, ${mod}.${params}.${ramp[1]}, ${mod}.${params}.${ramp[2]}); }
          chart plate { layout = box; fill = tone; grain = brushed; pattern ao { strength = 0.4; radius = 0.7u; } }
        }
      }`,
      `import "std/core/material/${mod}" as ${mod};`,
    );
    const res = compileOne(stdSrc);
    assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
    if (res.ok && res.products[0]?.kind === 'model') {
      const tex = Object.values(res.products[0].model.textures)[0]!;
      assert.ok(tex.pbr?.normal, `std ${mod}.${params} carries calibrated normal map`);
      assert.ok(
        tex.pbr?.metallicRoughness,
        `std ${mod}.${params} carries calibrated edge_wear MR+AO`,
      );
    }
  }
  const woodSrc = `ashfox 1
model main {
  import "std/core/material/wood" as wood;
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  component Body {
    requires rig skeleton: R;
    requires surface skin: wood.oak_timber;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube b1 { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plank; }
        cube b2 { at = (3u, 0u, -2u); size = (2u, 2u, 2u); surface = skin.bark; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use body : Body { skeleton = R; skin = wood.oak_timber; }
}`;
  const woodRes = compileOne(woodSrc);
  assert.equal(woodRes.ok, true, woodRes.ok ? '' : JSON.stringify(woodRes.diagnostics));
  if (woodRes.ok && woodRes.products[0]?.kind === 'model') {
    const tex = Object.values(woodRes.products[0].model.textures)[0]!;
    assert.ok(tex.pbr?.normal, 'std wood.oak_timber carries calibrated normal map');
    assert.ok(tex.pbr?.metallicRoughness, 'std wood.oak_timber carries calibrated edge_wear MR+AO');
  }

  // Structure GLB with tile normals + TANGENT
  const sc = sliceShowcaseWorkspaceCached({ structures: ['kiln_hall'] });
  const prod = sc.products.find((p) => p.kind === 'structure');
  assert.ok(prod && prod.kind === 'structure', 'expected a compiled structure');
  const bundle = await exportStructureGltfResolved(
    prod.structure,
    'kiln_hall',
    testStructureSource('kiln_hall'),
  );
  const glbFile = bundle.files.find((f) => f.path.endsWith('.glb'));
  assert.ok(glbFile && glbFile.kind === 'binary');
  const parsed = parseGlb(glbFile.data);
  assert.ok(parsed.gltf.materials.some((m) => m.normalTexture !== undefined));
  assert.ok(
    parsed.gltf.meshes.some((m) => m.primitives.some((p) => p.attributes.TANGENT !== undefined)),
  );
  const rep = await validator.validateBytes(glbFile.data);
  assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues.messages));
};

const run = async (): Promise<void> => {
  testScharrNormalSynthesis();
  testCurvatureAndBentAo();
  testOrthogonalTangents();
  await testZeroOverheadAndActiveNormalGltf();
  await testStdMaterialImportsAndStructure();
  console.log('normalMap, 3D curvature, and glTF TANGENT tests ok');
};

registerTest(run());
