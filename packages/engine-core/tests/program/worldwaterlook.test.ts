import { waterPresets } from '../support/defaults';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import {
  compileWaterBodyPrimitives,
  splitWaterBuffersByBody,
} from '../../src/export/targets/gltf/world/worldWaterLook';
import { waterPlanarUvs } from '../../src/export/targets/gltf/world/waterUv';
import { waterSpec } from '../support/defaults';
import type { WorldProduct, WorldRiver, WorldLake } from '../../src/compiler/world/contract';
import {
  resolveTriangleWaterBody,
  sampleWaterMotion,
} from '../../src/export/targets/gltf/world/worldWaterBody';
import { showcaseEntryNames } from '../support/showcasecache';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  WATER_BODY_KINDS,
  WATER_FOAM_STYLES,
  WORLD_WATER_DEFAULT_SETTINGS,
} from '../../../../packages/library/sdk/spec/water';
import type { ResolvedWater } from '../../../../packages/library/sdk/spec/worldManifest';
import { createAshfoxWaterMaterial } from '../../../../packages/library/sdk/three/adapters/v185';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { moduleOnlyViolation } from '../../src/project/directory/canonicalLayout';
import { inspectNativeSource } from '../../src/project/directory/source';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileWithStdLook, testWorldWater } from '../support/look';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const STD_WATER_PATH = virtualLibraryLogicalPath(waterSpec);
const STD_WATER_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'packages', STD_WATER_PATH), 'utf8');

const PRESET_SET = new Set<string>(waterPresets);
const KIND_SET = new Set<string>(WATER_BODY_KINDS);
const FOAM_SET = new Set<string>(WATER_FOAM_STYLES);

const WORLD_BASE = (extra = ''): string => `ashfox 1
world water_probe {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 2; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 48; elevation = 24; climate = tundra; blend = 16; }
  region basin { landform = continent; at = (0, 0); radius = 90; elevation = 4; climate = temperate; blend = 0; }
${extra}
}
`;

// 1. std/core/water/presets obeys layout.module-only and resolves all 9 seed presets.
const testStdWaterPresets = (): void => {
  assert.equal(
    moduleOnlyViolation(STD_WATER_PATH, inspectNativeSource(STD_WATER_SOURCE, STD_WATER_PATH).kind),
    null,
  );
  const lib = testWorldWater('water_probe.ashfox');
  for (const id of waterPresets) {
    assert.ok(lib.presets[id], `preset ${id} resolved from std/core/water/presets`);
  }
  assert.ok(lib.rules.size > 0, 'derivation rules resolved');

  // AC4: 4 legacy presets match exact prior WATER_OPTICAL_PRESETS values byte-identically.
  const expectedLegacy = {
    alpine_stream: {
      extinctionPerMeter: [0.46, 0.085, 0.045],
      scatterAlbedo: [0.02, 0.032, 0.03],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.04,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.55,
    },
    temperate_river: {
      extinctionPerMeter: [0.62, 0.28, 0.24],
      scatterAlbedo: [0.06, 0.052, 0.03],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.06,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.35,
    },
    deep_ocean: {
      extinctionPerMeter: [0.48, 0.072, 0.032],
      scatterAlbedo: [0.004, 0.012, 0.03],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.08,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.15,
    },
    coastal_shallow: {
      extinctionPerMeter: [0.7, 0.3, 0.34],
      scatterAlbedo: [0.03, 0.05, 0.038],
      fresnelF0: 0.02,
      fresnelMax: 0.96,
      minSurfaceAlpha: 0.06,
      ggxRoughness: 0.05,
      toksvigDistMeters: 38.0,
      toksvigRoughnessGain: 0.28,
      causticStrength: 0.6,
    },
  } as const;
  for (const [id, want] of Object.entries(expectedLegacy)) {
    const got = lib.presets[id as keyof typeof expectedLegacy];
    assert.deepEqual(got.extinctionPerMeter, want.extinctionPerMeter, `${id}.extinctionPerMeter`);
    assert.deepEqual(got.scatterAlbedo, want.scatterAlbedo, `${id}.scatterAlbedo`);
    assert.equal(got.fresnelF0, want.fresnelF0, `${id}.fresnelF0`);
    assert.equal(got.fresnelMax, want.fresnelMax, `${id}.fresnelMax`);
    assert.equal(got.minSurfaceAlpha, want.minSurfaceAlpha, `${id}.minSurfaceAlpha`);
    assert.equal(got.ggxRoughness, want.ggxRoughness, `${id}.ggxRoughness`);
    assert.equal(got.toksvigDistMeters, want.toksvigDistMeters, `${id}.toksvigDistMeters`);
    assert.equal(got.toksvigRoughnessGain, want.toksvigRoughnessGain, `${id}.toksvigRoughnessGain`);
    assert.equal(got.causticStrength, want.causticStrength, `${id}.causticStrength`);
  }
};

// 2. AC1: Every water body in every showcase world resolves through the rules with no per-world code.
const testShowcaseWorldWaterResolution = (): void => {
  const worldIds = showcaseEntryNames('worlds');
  assert.ok(worldIds.length > 0, 'showcase worlds exist');

  let totalBodies = 0;
  for (const worldId of worldIds) {
    const product = compileShowcaseWorld(worldId);
    const manifest = readWorldManifest(JSON.parse(buildWorldManifestJson(product, [], false, [])));
    assert.ok(Array.isArray(manifest.water), `${worldId} emits water[] in manifest`);
    const seen = new Set<string>();
    for (const body of manifest.water!) {
      assert.ok(!seen.has(body.id), `${worldId} unique water body id ${body.id}`);
      seen.add(body.id);
      assert.ok(PRESET_SET.has(body.preset), `${worldId}:${body.id} valid preset ${body.preset}`);
      assert.ok(KIND_SET.has(body.kind), `${worldId}:${body.id} valid kind ${body.kind}`);
      assert.ok(FOAM_SET.has(body.foamStyle), `${worldId}:${body.id} valid foam ${body.foamStyle}`);
      assert.ok(body.clarity >= 0 && body.clarity <= 1, `${worldId}:${body.id} clarity in [0,1]`);
      totalBodies += 1;
    }
  }
  assert.ok(totalBodies > 0, 'showcase worlds resolve at least one water body');
};

// 3. AC2: World-level and per-body water overrides change only targeted bodies; invalid inputs fail closed.
const testOverridesAndErrors = (): void => {
  const base = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  assert.ok(base.water.length >= 2, `expected >= 2 water bodies, got ${base.water.length}`);
  const targetId = base.water[0]!.id;
  const untouchedId = base.water[1]!.id;

  assert.throws(
    () =>
      compileWithStdLook(
        parseWorldSource(WORLD_BASE('  water { preset = lava_pool; }'), 'water_probe.ashfox'),
      ),
    /water preset/,
  );
  const worldMurky = compileWithStdLook(
    parseWorldSource(WORLD_BASE('  water { preset = murky_pond; }'), 'water_probe.ashfox'),
  );
  for (const body of worldMurky.water) {
    assert.equal(body.preset, 'murky_pond');
  }

  const bodyTuned = compileWithStdLook(
    parseWorldSource(
      WORLD_BASE(`  water ${targetId} { clarity = 0.2; foam_strength = 0.9; }`),
      'water_probe.ashfox',
    ),
  );
  const baseTarget = base.water.find((b) => b.id === targetId)!;
  const tunedTarget = bodyTuned.water.find((b) => b.id === targetId)!;
  const baseOther = base.water.find((b) => b.id === untouchedId)!;
  const tunedOther = bodyTuned.water.find((b) => b.id === untouchedId)!;
  assert.equal(tunedTarget.clarity, 0.2);
  assert.equal(tunedTarget.foamStrength, 0.9);
  assert.ok(
    tunedTarget.extinctionPerMeter[0] > baseTarget.extinctionPerMeter[0],
    'lower clarity scales extinction upward',
  );
  assert.deepEqual(tunedOther, baseOther, 'per-body override leaves other bodies unchanged');

  const badInputs: readonly [string, RegExp][] = [
    ['  water { unknown_key = 1; }', /unknown_key/],
    ['  water { foam_style = bubbles; }', /water foam_style/],
    ['  water { clarity = 1.5; }', /clarity in \[0, 1\]/],
    [`  water ${targetId} { clarity = 0.3; }\n  water ${targetId} { clarity = 0.4; }`, /water/],
  ];
  for (const [snippet, pattern] of badInputs) {
    assert.throws(
      () => parseWorldSource(WORLD_BASE(snippet), 'water_probe.ashfox'),
      (err: unknown) => err instanceof WorldInputError && pattern.test(err.message),
      `expected WorldInputError matching ${pattern} for: ${snippet}`,
    );
  }
};

// 4. Three.js water material binds ResolvedWater uniforms & readWorldManifest enforces closed schema.
const testThreeBindingAndClosedWire = (): void => {
  const base = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  const body = base.water[0]!;
  const mat = createAshfoxWaterMaterial(new Set(), undefined, { resolved: body });
  assert.equal(
    mat.uniforms.uFlowSpeed!.value,
    WORLD_WATER_DEFAULT_SETTINGS.flowSpeed * body.flowSpeedScale,
  );
  assert.equal(mat.uniforms.uClarity!.value, body.clarity);
  assert.equal(mat.uniforms.uWaveHeight!.value, body.waveScale);
  assert.equal(mat.uniforms.uRefraction!.value, body.refractionStrength);
  assert.equal(mat.uniforms.uFoamStrength!.value, body.foamStrength);
  assert.equal(mat.uniforms.uCausticsStrength!.value, body.causticStrength);
  assert.deepEqual(mat.uniforms.uWaterAbsorbCoeff!.value.toArray(), [...body.extinctionPerMeter]);
  assert.deepEqual(mat.uniforms.uWaterShallowCol!.value.toArray(), [...body.scatterAlbedo]);
  assert.ok(mat.fragmentShader.includes(String(body.ggxRoughness)), 'shader binds ggxRoughness');
  mat.dispose();

  const scaledMat = createAshfoxWaterMaterial(new Set(), undefined, {
    resolved: { ...body, flowSpeedScale: 2.5 },
    worldFlowSpeed: 1.2,
  });
  assert.equal(scaledMat.uniforms.uFlowSpeed!.value, 3.0, 'uFlowSpeed scales by flowSpeedScale');
  scaledMat.dispose();

  const raw = JSON.parse(buildWorldManifestJson(base, [], false, [])) as {
    water: ResolvedWater[];
  };
  assert.throws(
    () => readWorldManifest({ ...raw, water: [{ ...raw.water[0]!, extraKey: 1 }] }),
    /unknown field/,
  );
  assert.throws(
    () => readWorldManifest({ ...raw, water: [raw.water[0]!, raw.water[0]!] }),
    /duplicates id/,
  );
  assert.throws(
    () => readWorldManifest({ ...raw, water: [{ ...raw.water[0]!, preset: '' }] }),
    /preset/,
  );
  assert.throws(
    () => readWorldManifest({ ...raw, water: [{ ...raw.water[0]!, clarity: 2 }] }),
    /clarity/,
  );
};

const triangle = (
  product: WorldProduct,
  x: number,
  y: number,
  z: number,
  marine: number,
  step: number,
  cascade = false,
) => {
  const mesh = {
    positions: [x - step, y, z - step, x + step, y, z - step, x, y, z + 2 * step],
    depth: Array(3).fill(1 + marine),
    indices: [0, 1, 2],
    colors: [],
    normals: [],
    uvs: [],
  };
  return resolveTriangleWaterBody(mesh, product, 0, 1, 2, cascade, 3);
};

// Independent exhaustive reference for horizontal reaches, including point rivers.
const exhaustive = (product: WorldProduct, x: number, y: number, z: number, marine: number) => {
  if (marine >= 0.85) return 0;
  let best = Infinity;
  let id = 'sea';
  for (const lake of product.lakes) {
    const d = Math.hypot(x - lake.center[0], z - lake.center[1]);
    if (Math.abs(y - lake.waterLevel) <= 2 && d <= lake.radius + 4 && d < best) {
      best = d;
      id = lake.id;
    }
  }
  if (id === 'sea') {
    for (const river of product.rivers) {
      const xs = river.points.map((p) => p[0]);
      const d = Math.hypot(
        Math.max(0, Math.min(...xs) - x, x - Math.max(...xs)),
        z - river.points[0]![2],
      );
      if (d <= Math.max(5, river.width / 2 + 3) && d < best) {
        best = d;
        id = river.id;
      }
    }
  }
  return product.water.findIndex((b) => b.id === id);
};

const verifyWaterUvs = (product: WorldProduct) => {
  // Two triangles share an edge between the long river and open water.
  const positions = [-8, 0, -2, 8, 0, -2, 0, 0, -5, 0, 0, -32];
  const normals = [0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1];
  const planar = [-1, -0.25, 1, -0.25, -0.625, -0, 0, -0];
  const authored = [0, 1, 1, 1, 0, 0, 1, 0];
  const materials = new Map([0, 1].map((i) => [i, { surface: i, cascade: -1 }] as const));
  const reference = (uvs: number[]) => {
    const writer = new GltfBinaryWriter();
    const slices = [
      [1, 0, 3],
      [0, 1, 2],
    ].map((vertices, bodyIndex) => ({
      bodyIndex,
      product,
      isCascade: false,
      buf: {
        positions: vertices.flatMap((i) => positions.slice(i * 3, i * 3 + 3)),
        normals: vertices.flatMap((i) => normals.slice(i * 3, i * 3 + 3)),
        uvs: vertices.flatMap((i) => uvs.slice(i * 2, i * 2 + 2)),
        colors: [],
        indices: [0, 1, 2],
      },
    }));
    const primitives = compileWaterBodyPrimitives(writer, slices, materials);
    return { primitives, bytes: writer.toUint8Array() };
  };
  const compile = (uvs: number[]) => {
    Object.freeze(uvs);
    let allocations = 0;
    const check = (coords: number[], xyz: number[], axes: number[]) => {
      const result = waterPlanarUvs(xyz, axes, coords);
      if (result !== coords) allocations++;
      return result;
    };
    const valid = uvs.length === 8;
    assert.deepEqual(check(uvs, positions, normals), valid ? uvs : planar);
    const slices = splitWaterBuffersByBody(
      { positions, normals, uvs, indices: [0, 1, 2, 1, 0, 3], colors: [] },
      product,
    );
    assert.deepEqual(
      slices.map((s) => s.bodyIndex),
      [0, 1],
    );
    for (const { buf } of slices) {
      Object.freeze(buf.uvs);
      assert.equal(check(buf.uvs, buf.positions, buf.normals), buf.uvs);
    }
    const writer = new GltfBinaryWriter();
    const primitives = compileWaterBodyPrimitives(writer, slices, materials);
    assert.equal(allocations, valid ? 0 : 1);
    return { primitives, bytes: writer.toUint8Array() };
  };
  const expected = reference(planar);
  assert.deepEqual(compile(planar), expected);
  assert.deepEqual(compile([]), expected);
  assert.deepEqual(compile([99]), expected);
  assert.notDeepEqual(compile(authored).bytes, expected.bytes);
  assert.deepEqual(compile(authored), reference(authored));
  assert.deepEqual(waterPlanarUvs(positions, normals), planar);
};

const testIndexedWater = () => {
  const base = compileWithStdLook(parseWorldSource(WORLD_BASE(), 'water_probe.ashfox'));
  const sea = { ...base.water[0]!, kind: 'ocean', id: 'sea', waveScale: 1 } as const;
  const rivers: WorldRiver[] = [
    {
      id: 'long',
      points: [
        [-64, 0, -2],
        [-16, 0, -2],
        [64, 0, -2],
      ],
      width: 2,
      maxFlow: 1,
    },
    { id: 'short', points: [[0, 0, 2]], width: 12, maxFlow: 1 },
    {
      id: 'point',
      points: [
        [40, 0, 12],
        [40, 0, 12],
      ],
      width: 3,
      maxFlow: 1,
    },
  ];
  const lakes: WorldLake[] = [
    { id: 'west', center: [-10, 20], radius: 10, waterLevel: 2, cellCount: 1 },
    { id: 'east', center: [10, 20], radius: 6, waterLevel: 2, cellCount: 1 },
  ];
  const product: WorldProduct = {
    ...base,
    rivers,
    lakes,
    waterfalls: [],
    water: [
      sea,
      ...rivers.map(({ id }, i) => ({
        ...sea,
        id,
        kind: 'river' as const,
        waveScale: 0.1 + i * 0.1,
      })),
      ...lakes.map(({ id }, i) => ({
        ...sea,
        id,
        kind: 'lake' as const,
        waveScale: 0.6 + i * 0.1,
      })),
    ],
  };
  verifyWaterUvs(product);
  for (const step of [1, 2, 4]) {
    for (const [x, y, z] of [
      [0, 0, 0],
      [0, 0, 2],
      [0, 0, 20],
      [-24, 4, 20],
      [-24, 4.01, 20],
      [-24.001, 2, 20],
      [40, 0, 17],
      [64, 0, -2],
      [65, 0, -2],
      [-64, 0, -7],
    ] as const) {
      for (const marine of [0, 0.5, 0.84, 0.86]) {
        assert.equal(
          triangle(product, x, y, z, marine, step),
          exhaustive(product, x, y, z, marine),
        );
        const fresh = product.water[x > 64 ? 0 : exhaustive(product, x, y, z, 0)]!;
        const weight = fresh.kind === 'river' ? marine : 0;
        assert.equal(
          sampleWaterMotion(product, x, y, z, marine)[0],
          fresh.waveScale * (1 - weight) + weight,
        );
      }
    }
  }
  for (const count of [128, 256]) testDistantFeatures(product, count);
};

const testDistantFeatures = (product: WorldProduct, count: number) => {
  let reads = 0;
  const points = Array.from(
    { length: count + 1 },
    (_, i) =>
      new Proxy<readonly [number, number, number]>([i, 0, 45], {
        get(target, key) {
          if (key === '0') reads++;
          return Reflect.get(target, key);
        },
      }),
  );
  const lakes = Array.from({ length: count }, (_, i) => ({
    ...product.lakes[0]!,
    id: 'pond' + i,
    get center(): readonly [number, number] {
      reads++;
      return [i, 45];
    },
  }));
  const remote = {
    ...product,
    lakes,
    rivers: [{ ...product.rivers[0]!, points }],
    water: [...product.water, ...lakes.map(({ id }) => ({ ...product.water[4]!, id }))],
  };
  sampleWaterMotion(remote, 0, 0, 0, 0);
  assert.ok(reads > 0);
  reads = 0;
  for (const x of [-64, 0, 64, 96]) {
    assert.equal(triangle(remote, x, 0, -20, 0, 1), 0);
    assert.equal(sampleWaterMotion(remote, x, 0, -20, 0)[0], 1);
  }
  assert.equal(reads, 0);
};

testIndexedWater();
testStdWaterPresets();
testShowcaseWorldWaterResolution();
testOverridesAndErrors();
testThreeBindingAndClosedWire();
console.log('worldwaterlook tests ok');
