import './ambientpacking';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { emptyHooksDocument, generateRuntimeSdk, type HooksDocument } from '../../src';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { validateTextures } from '../../src/validation/document/textures';
import { floraCoverage } from '../../../../packages/library/sdk/three/adapters/v185';
import { patchThreeTerrainArrayShaderSource } from '../../src/exports/worldSdk';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { multiplyMat4, trsMat4, type Mat4 } from '../../src/export/targets/gltf/mesh/transform';
import {
  emitGlslCore,
  gf,
  probeSwitch,
  runBrowserModule,
  runWebgl2Probes,
} from '../support/chromeHarness';
import { checkLayerDecoder } from '../support/layerdecoder';
import { registerTest } from '../support/pending';

// 1. Pure data: GLB bone-chain rest-rotated anchor & hitzone placement.
const SIN45 = Math.SQRT1_2;
const doc = {
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [
    {
      name: 'root',
      children: [1],
      extras: { ashfoxId: 'root', ashfoxKind: 'bone' },
    },
    {
      name: 'arm',
      translation: [0.5, 1, 0],
      rotation: [0, 0, SIN45, SIN45],
      extras: { ashfoxId: 'arm', ashfoxKind: 'bone' },
    },
  ] as GltfNode[],
} as unknown as GltfDocument;
const hooks = {
  ...emptyHooksDocument('rig'),
  anchors: [
    {
      id: 'hand_tip',
      schema: 'std.slot',
      position: [8, 24, 2],
      normal: [0, 1, 0],
      rotation: [0, 0, 0],
      space: '3d',
      bone: 'arm',
      props: {},
    },
  ],
  colliders: {
    profile: 'creature',
    colliders: [],
    hitzones: [
      {
        id: 'forearm',
        bone: 'arm',
        shape: 'box',
        multiplier: 1.5,
        tag: 'limb',
        center: [0.25, 1.25, 0.1],
        localCenter: [-0.25, 0.25, 0.1],
        size: [0.5, 0.2, 0.2],
      },
    ],
  },
} as unknown as HooksDocument;
const out = appendHooksToGltfDocument(doc, hooks, { unitScale: 1 / 16 });
const worldOf = (index: number): Mat4 => {
  const chain: number[] = [];
  for (let cur: number | undefined = index; cur !== undefined;) {
    chain.unshift(cur);
    cur = out.nodes.findIndex((n) => n.children?.includes(cur!));
    if (cur < 0) cur = undefined;
  }
  return chain.reduce<Mat4>(
    (acc, idx) => {
      const n = out.nodes[idx]!;
      return multiplyMat4(
        acc,
        trsMat4(n.translation ?? [0, 0, 0], n.rotation ?? [0, 0, 0, 1], n.scale ?? [1, 1, 1]),
      );
    },
    trsMat4([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]),
  );
};
const near = (a: number, b: number, label: string): void =>
  assert.ok(Math.abs(a - b) < 1e-6, `${label}: ${a} != ${b}`);
const nodeIndex = (name: string): number => {
  const idx = out.nodes.findIndex((n) => n.name === name);
  assert.ok(idx >= 0, `missing ${name}`);
  return idx;
};
for (const [name, expected] of [
  ['anchor_hand_tip', [0.5, 1.5, 0.125]],
  ['hitzone_forearm', [0.25, 1.25, 0.1]],
] as const) {
  const idx = nodeIndex(name);
  assert.ok(out.nodes[1]!.children?.includes(idx));
  expected.forEach((v, axis) => near(worldOf(idx)[12 + axis]!, v, `${name}[${axis}]`));
}
const hzWorld = worldOf(nodeIndex('hitzone_forearm'));
near(hzWorld[0]!, 1, 'hz x');
near(hzWorld[5]!, 1, 'hz y');
near(hzWorld[10]!, 1, 'hz z');

// 2. Pure data: Cross-engine SDK contracts (Three, Unity, Godot) & POM texture validation.
const sdkFile = (target: 'three' | 'unity' | 'godot', name: string): string =>
  generateRuntimeSdk(target, ['m']).find((f) => f.fileName === name)!.content;
const [three, csRuntime, csActor, gdRuntime, gdActor] = [
  sdkFile('three', 'ashfox-three.ts'),
  sdkFile('unity', 'AshfoxRuntime.cs'),
  sdkFile('unity', 'AshfoxAssetActor.cs'),
  sdkFile('godot', 'ashfox_runtime.gd'),
  sdkFile('godot', 'ashfox_actor.gd'),
];
for (const src of [three, csActor, gdActor]) {
  assert.doesNotMatch(src, /position\[0\]\s*\/\s*16|float\(pos\[0\]\) \/ 16/);
  assert.match(src, /has no GLB node/);
}
assert.doesNotMatch(csActor, /localCenter/);
assert.match(csActor, /_bones\.TryGetValue\("hitzone_" \+ hz\.id, out var node\)/);
assert.match(gdActor, /find_child\("hitzone_" \+ hz_id, true, false\)/);
assert.doesNotMatch(gdActor, /hz\.get\("center"/);
for (const src of [csRuntime, gdRuntime]) {
  for (const key of ['ashfoxLoop', 'ashfoxDurationSeconds', 'ashfoxCues', '0x46546C67'])
    assert.ok(src.includes(key), key);
}
assert.ok(csRuntime.includes('ex.ashfoxLoop != "hold_on_last_frame"'));
assert.ok(gdRuntime.includes('["loop", "once", "hold_on_last_frame"]'));
assert.match(csRuntime, /public void RegisterModelGlb\(string assetId, byte\[\] glb\)/);
assert.match(gdRuntime, /func register_model_glb\(asset_id: String, glb_path: String\) -> void:/);
assert.match(csActor, /_runtime\.FindClipMeta\(AssetId, clipName\)/);
assert.match(gdActor, /_runtime\.find_clip_meta\(asset_id, clip_name\)/);
assert.doesNotMatch(csActor, /clip\.events|OnAshfoxVfxCue/);
assert.doesNotMatch(gdActor, /TYPE_METHOD/);
for (const kind of ['"vfx"', '"sound"']) {
  assert.ok(csActor.includes(`cue.kind == ${kind}`) && gdActor.includes(`kind == ${kind}`), kind);
}
assert.match(csRuntime, /RegisterVfxPrefab\(string id, GameObject prefab, AshfoxVfxSpec spec\)/);
assert.match(csRuntime, /RestartVfxClip\(instance, loop\)/);
assert.match(
  gdRuntime,
  /func register_vfx_scene\(vfx_id: String, scene_res: PackedScene, spec: Dictionary\)/,
);
assert.match(gdRuntime, /_restart_vfx_clip\(instance, loop\)/);
assert.match(
  csRuntime,
  /ToUnity\(float\[\] v\) => v != null && v\.Length >= 3 \? new Vector3\(-v\[0\], v\[1\], v\[2\]\)/,
);
assert.match(csRuntime, /SampleHeight01\(byte\[\] heightBin, int n, float fx, float fz\)/);
for (const q of ['IsWalkableAt(', 'ZonesAt(', 'ChunksInRadius(', 'FindPath(']) {
  const start = csRuntime.indexOf(q);
  assert.ok(start >= 0 && /AshfoxGltfSpace\./.test(csRuntime.slice(start, start + 900)), q);
}

const rootDir = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const csTerrainArr = sdkFile('unity', 'AshfoxWorldTerrainArray.shader');
const gdTerrainArr = readRepo(
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader',
);
const { fragmentShader: threePom } = patchThreeTerrainArrayShaderSource(
  THREE.ShaderLib.standard.vertexShader,
  THREE.ShaderLib.standard.fragmentShader,
);
[csTerrainArr, gdTerrainArr, threePom].forEach(checkLayerDecoder);
assert.equal(
  readRepo('packages/library/sdk/three/core/worldPost.ts').includes('scene.traverse'),
  false,
);
assert.match(csRuntime, /InteriorCullDistanceM = 64f;/);
assert.match(gdRuntime, /INTERIOR_CULL_DIST_M: float = 64\.0/);
assert.match(csRuntime, /StampWaterMeshToGrid[\s\S]*mesh\.vertices/);
assert.equal(csRuntime.includes('StampWaterBoundsToGrid'), false);
assert.match(gdRuntime, /_stamp_water_mesh[\s\S]*Mesh\.ARRAY_VERTEX/);
assert.equal(gdRuntime.includes('_stamp_water_aabb'), false);

const pomFunctions = [
  ...readRepo('packages/library/sdk/shader-core/terrainPom.core.glsl').matchAll(
    /(?:float|vec2) (ashfoxPom\w+)\(/g,
  ),
];
assert.ok(pomFunctions.length >= 7);
for (const shader of [csTerrainArr, gdTerrainArr]) {
  const outside = shader.split('@ashfox:generated-end terrainPom')[1]!;
  for (const [, name] of pomFunctions) {
    if (name !== 'ashfoxPomTransmissionFloor') assert.ok(outside.includes(name!), name);
  }
}
for (const pomDepthM of [0.05, 0.0501]) {
  const errors: string[] = [];
  validateTextures(
    {
      tile: {
        id: 'tile',
        name: 'tile',
        width: 16,
        height: 16,
        visible: true,
        sampling: 'nearest',
        colorSpace: 'srgb',
        renderMode: 'default',
        renderSides: 'front',
        source: {
          bucket: 'textures',
          key: 'tile',
          contentType: 'image/png',
          contentHash: 'hash',
        },
        pbr: { roughness: 1, metallic: 0, pomDepthM },
      },
    },
    { valid: true, add: (f) => errors.push(f.path!) },
  );
  assert.deepEqual(errors, pomDepthM > 0.05 ? ['textures.tile.pbr.pomDepthM'] : []);
}
for (const samples of [0, 1, 2, 4]) {
  assert.equal(floraCoverage(LOOK_QUALITY_TIERS.mobile, samples), false);
  assert.equal(floraCoverage(LOOK_QUALITY_TIERS.high, samples), samples >= 2);
}

// 3. Real Chrome WebGL2 execution of shipped terrainPom.core.glsl + real Three.js POM & flora binding.
const runParityWebgl = async (): Promise<void> => {
  const scalarProbes = [
    `vec4(ashfoxPomTransmission(2.0, 1.0, -1.0), ashfoxPomTransmission(2.0, 1.0, 0.0), ashfoxPomTransmission(2.0, 0.0, 1.0), ashfoxPomTransmission(2.0, 1.0, 1.0))`,
    `vec4(ashfoxPomDepth(0.05, 0.1), ashfoxPomDepth(0.05, 0.35), ashfoxPomDepth(0.05, 1.0) * (1.0 - smoothstep(5.0, 10.0, 7.5)), ashfoxPomAo(0.0))`,
  ];
  const reliefHelper = `
float centerDepth(float side, float off, float h) {
  vec3 v = mix(vec3(off + side * 0.5, side * 0.5, h), vec3(off - side * 0.5, -side * 0.5, h), 0.5);
  float dist = length(v);
  return ashfoxPomDepth(0.05, v.z / max(dist, 0.0001)) * (1.0 - smoothstep(5.0, 10.0, dist));
}`;
  const reliefProbes = [
    `vec4(centerDepth(9.0, 0.0, 0.5), centerDepth(1.0, 0.0, 0.5), centerDepth(9.0, 1.0, 0.5), centerDepth(1.0, 1.0, 0.5))`,
    `vec4(centerDepth(9.0, 2.0, 0.125), centerDepth(1.0, 2.0, 0.125), centerDepth(9.0, 0.0, 7.5), centerDepth(1.0, 0.0, 7.5))`,
  ];
  const clampProbes = [-2, 0, 1].flatMap((tile) =>
    [0, 0.001, 0.5, 0.999].flatMap((uv) =>
      [-2, -0.02, 0.02, 2].map((d) => {
        const o = tile + uv;
        return `vec4(ashfoxPomClamp(vec2(${gf(o)},${gf(o)}),vec2(${gf(d)},${gf(d)}),0.05,vec4(${gf(tile)},${gf(tile)},${gf(tile + 0.9999)},${gf(tile + 0.9999)})),${gf(tile)},${gf(o)})`;
      }),
    ),
  );
  const pomGlsl = emitGlslCore('noise', 'surface', 'terrainPom');
  const [sRows, rRows, cRows] = await runWebgl2Probes([
    {
      label: 'sdkparity-pom-scalar',
      glsl: pomGlsl,
      main: probeSwitch(scalarProbes),
      count: scalarProbes.length,
    },
    {
      label: 'sdkparity-pom-relief',
      glsl: `${pomGlsl}\n${reliefHelper}`,
      main: probeSwitch(reliefProbes),
      count: reliefProbes.length,
    },
    {
      label: 'sdkparity-pom-clamp',
      glsl: pomGlsl,
      main: probeSwitch(clampProbes),
      count: clampProbes.length,
    },
  ]);

  assert.deepEqual(sRows![0]!.slice(0, 3), [1, 1, 1]);
  assert.ok(Math.abs(sRows![0]![3]! - 0.4) < 1e-5, 'full occlusion clamps to 0.4 floor');
  assert.equal(sRows![1]![0], 0);
  assert.ok(
    Math.abs(sRows![1]![1]! - 0.05) < 1e-5 &&
      Math.abs(sRows![1]![2]! - 0.025) < 1e-5 &&
      Math.abs(sRows![1]![3]! - 0.45) < 1e-5,
  );
  assert.ok(
    Math.abs(rRows![0]![0]! - 0.05) < 1e-5 && Math.abs(rRows![0]![0]! - rRows![0]![1]!) < 1e-5,
  );
  assert.ok(
    Math.abs(rRows![0]![2]! - rRows![0]![3]!) < 1e-5 && rRows![1]![0] === 0 && rRows![1]![1] === 0,
  );
  assert.ok(
    Math.abs(rRows![1]![2]! - 0.025) < 1e-5 && Math.abs(rRows![1]![2]! - rRows![1]![3]!) < 1e-5,
  );
  for (const [hx, hy, tile, orig] of cRows!) {
    assert.ok(Math.abs(hx! - orig!) <= 0.0501 && Math.abs(hy! - orig!) <= 0.0501);
    assert.equal(Math.floor(hx!), Math.round(tile!));
    assert.equal(Math.floor(hy!), Math.round(tile!));
  }

  const compiled = await runBrowserModule<{
    readonly tiers: readonly {
      tier: string;
      height: boolean;
      key: string;
      depth: readonly number[];
    }[];
    readonly threwBadDepth: boolean;
    readonly floraOk: boolean;
    readonly glErr: number;
  }>(`
    import * as THREE from 'three';
    import { LOOK_QUALITY_TIERS, type LookQualityTier } from './packages/library/sdk/spec/look';
    import { bindWorldRootPom, bindChunkFloraMeshes, floraCoverage } from './packages/library/sdk/three/adapters/v185';
    export async function run() {
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(8, 8, false);
      renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
      const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 0, 4);
      const tiers: { tier: string; height: boolean; key: string; depth: number[] }[] = [];
      let threwBadDepth = false;
      try {
        for (const tier of Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[]) {
          for (const height of [true, false]) {
            const map = new THREE.DataTexture(new Uint8Array(64).fill(180), 4, 4);
            map.needsUpdate = true;
            const mat = new THREE.MeshPhysicalMaterial({ map, roughnessMap: height ? map : null });
            mat.userData.ashfoxTerrainArray = { cols: 2, rows: 2, tilePx: 2, layerCount: 2, pomDepthM: [0.05, 0.015] };
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
            const scene = new THREE.Scene(); scene.add(mesh);
            bindWorldRootPom(mesh, mesh, { quality: tier });
            let depth: number[] = [];
            const prev = (mesh.material as THREE.Material).onBeforeCompile;
            (mesh.material as THREE.Material).onBeforeCompile = function (s, r) { prev.call(this, s, r); depth = Array.from(s.uniforms.uAshfoxPomDepth!.value.slice(0, 2)); };
            renderer.render(scene, cam);
            tiers.push({ tier, height, key: (mesh.material as THREE.Material).customProgramCacheKey(), depth });
            mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); map.dispose();
          }
        }
        try {
          const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
          const mat = new THREE.MeshPhysicalMaterial({ map, roughnessMap: map });
          mat.userData.ashfoxTerrainArray = { cols: 2, rows: 2, tilePx: 2, layerCount: 2, pomDepthM: [0.0501, 0.015] };
          bindWorldRootPom(new THREE.Mesh(new THREE.BoxGeometry(), mat), new THREE.Group(), { quality: 'high' });
        } catch (err) { threwBadDepth = /Invalid terrain layer relief depths/.test(String(err)); }

        let floraOk = true;
        for (const samples of [0, 2]) {
          const env = { windSpeed: 0, sunColor: { value: new THREE.Color(1, 0.6, 0.25) }, alphaToCoverage: floraCoverage(LOOK_QUALITY_TIERS.high, samples) };
          for (const name of ['world_scatter', 'world_leaf_block', 'world_flora_mask']) {
            const mat = new THREE.MeshStandardMaterial({ alphaTest: 0.5 });
            mat.name = name;
            mat.userData.ashfoxFlora = { windSway: true, swayAmplitude: 0.1 };
            if (name === 'world_leaf_block') mat.userData.ashfoxSss = { grid: [2, 1], transmission: [0.125, 0.75] };
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat); mesh.castShadow = true;
            const scene = new THREE.Scene(); scene.add(mesh);
            bindChunkFloraMeshes(mesh, { value: 0 }, new Map(), undefined, env);
            let uAmp: { value: number } | undefined;
            const prev = (mesh.material as THREE.Material).onBeforeCompile;
            (mesh.material as THREE.Material).onBeforeCompile = function (s, r) { prev.call(this, s, r); uAmp = s.uniforms.uFloraAmp; };
            renderer.render(scene, cam);
            if (mesh.material.alphaToCoverage !== (name !== 'world_scatter' && samples >= 2)) floraOk = false;
            for (const sp of [0, 1, 2, 100]) { env.windSpeed = sp; if (!uAmp || Math.abs(uAmp.value - Math.min(0.34, 0.1 * sp)) > 1e-6) floraOk = false; }
            mesh.customDepthMaterial?.dispose(); mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); mat.dispose();
          }
        }
        return { tiers, threwBadDepth, floraOk, glErr: renderer.getContext().getError() };
      } finally { renderer.dispose(); renderer.forceContextLoss(); }
    }
  `);
  assert.equal(compiled.glErr, 0);
  assert.equal(compiled.threwBadDepth, true);
  assert.equal(compiled.floraOk, true);
  for (const row of compiled.tiers) {
    const spec = LOOK_QUALITY_TIERS[row.tier as LookQualityTier];
    const steps = row.height ? spec.pomSteps : 0;
    assert.equal(row.key.includes('|pom:'), steps > 0);
    if (steps) assert.ok(row.key.endsWith(`|pom:${steps}:${row.height ? spec.pomShadowSteps : 0}`));
    assert.deepEqual(row.depth, [0.05, 0.015].map(Math.fround));
  }
  console.log('sdkparity: hooks, cross-engine parity & real WebGL2 POM/flora verified');
};

registerTest(runParityWebgl());
