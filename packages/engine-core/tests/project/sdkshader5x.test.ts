import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { generateAllRuntimeSdks } from '../../src';
import {
  WORLD_AERIAL_FRAG_BODY,
  WORLD_AERIAL_FRAG_PARS,
  WORLD_AERIAL_VERT_BODY,
  WORLD_AERIAL_VERT_PARS,
  WORLD_FLORA_FADE_FRAG_BODY,
  WORLD_FLORA_FADE_VERT_BODY,
  WORLD_SKY_FRAGMENT_GLSL,
  WORLD_SKY_VERTEX_GLSL,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_VERTEX_GLSL,
  patchThreeTerrainArrayShaderSource,
} from '../../src/exports/worldSdk';
import {
  buildChunkLodGroup,
  updateChunkLodByBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const ASSET_IDS = ['world.demo'];

// 1. Vertex-hoisted Aerial Perspective (`vAshfoxAerial`) across all 3 engines
{
  assert.match(WORLD_AERIAL_VERT_BODY, /vAshfoxAerial\s*=/);
  assert.match(WORLD_AERIAL_VERT_PARS, /vec3 ashfoxEvalPhysicalSky\(/);
  assert.match(WORLD_AERIAL_VERT_BODY, /skyScatter = ashfoxEvalPhysicalSky\(/);
  assert.match(WORLD_AERIAL_VERT_BODY, /ashfoxEvalAerialFog\(/);
  assert.equal(/\b(?:length|exp|pow)\s*\(/.test(WORLD_AERIAL_FRAG_BODY), false);
  assert.match(
    WORLD_AERIAL_FRAG_BODY,
    /gl_FragColor\.rgb\s*=\s*mix\(gl_FragColor\.rgb,\s*vAshfoxAerial\.rgb,\s*vAshfoxAerial\.a\);/,
  );
  assert.match(WORLD_WATER_VERTEX_GLSL, /vAshfoxAerial\s*=/);
  assert.match(WORLD_WATER_FRAGMENT_GLSL, /mix\(col,\s*vAshfoxAerial\.rgb,\s*vAshfoxAerial\.a\)/);
  assert.equal(/uAerialRayleighGain/.test(WORLD_WATER_FRAGMENT_GLSL), false);
}

// 2. Single-pass Terrain Surface Setup, Analytic Voxel TBN, bounded POM (5..10m), 0 dihedral math
{
  const arr = patchThreeTerrainArrayShaderSource(
    THREE.ShaderLib.physical.vertexShader,
    THREE.ShaderLib.physical.fragmentShader,
  );
  // The same guarded noise section feeds both standalone POM and POM+aerial.
  const shared = /#ifndef ASHFOX_SHARED_NOISE[\s\S]*?#endif/;
  const pomNoise = shared.exec(arr.fragmentShader)?.[0];
  assert.ok(pomNoise);
  assert.equal(pomNoise, shared.exec(WORLD_AERIAL_VERT_PARS)?.[0]);
  assert.equal(pomNoise, shared.exec(WORLD_AERIAL_FRAG_PARS)?.[0]);
  assert.match(arr.fragmentShader, /ashfoxMacroVariation\(vAshfoxWorldPos\)/);
  assert.match(arr.fragmentShader, /ashfoxUvGradX = ashfoxUvTransform \* ashfoxUvDx/);
  assert.match(arr.fragmentShader, /ashfoxUvGradY = ashfoxUvTransform \* ashfoxUvDy/);
  assert.match(arr.fragmentShader, /ashfoxStochUv = ashfoxStochasticUv\(/);
  assert.match(arr.fragmentShader, /ashfoxBlockHash\(ivec3\(floor\(ashfoxCellPos\)\)\)/);
  assert.match(arr.vertexShader, /vAshfoxTView\s*=/);
  assert.match(arr.vertexShader, /ashfoxVoxelT/);
  assert.equal(/ashfoxSmoothNoise|SmoothNoise/.test(arr.fragmentShader), false);
  assert.equal(/ashfoxCellDihedral|uAshfoxLayerOrientMask/.test(arr.fragmentShader), false);
  const setupStart = arr.fragmentShader.indexOf('vec2 ashfoxArrBaseUv');
  const normEnd = arr.fragmentShader.indexOf('#include <clearcoat_normal_fragment_begin>');
  const arrFragCore = arr.fragmentShader.slice(setupStart, normEnd);
  assert.equal(/\b(?:cross|inversesqrt)\s*\(/.test(arrFragCore), false);
  // #694 gives Three.js a tier-bound march. Unity and Godot retain their three-step loops.
  assert.match(arr.fragmentShader, /for \(int i = 1; i <= ASHFOX_POM_STEPS; \+\+i\)/);

  const csTerrain = readRepo(
    'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader',
  ).replace(
    '// @ashfox:terrain-lit',
    readRepo('packages/library/sdk/unity/adapters/v6/shaders/TerrainLit.hlsl'),
  );
  const csFrag = csTerrain.slice(csTerrain.indexOf('half4 frag('));
  assert.match(csTerrain.slice(0, csTerrain.indexOf('half4 frag(')), /vAshfoxMacroVal\s*=/);
  assert.match(csTerrain.slice(0, csTerrain.indexOf('half4 frag(')), /vAshfoxAerial\s*=/);
  assert.equal(/ashfoxSmoothNoise|ddx|ddy|cross|rsqrt|length\(|exp\(|pow\(/.test(csFrag), false);
  assert.match(csTerrain, /_PomFadeStart.*=\s*5\.0/);
  assert.match(csTerrain, /_PomFadeEnd.*=\s*10\.0/);
  assert.match(csTerrain, /for \(int k = 1; k <= _AshfoxPomSteps; \+\+k\)/);
  assert.match(csTerrain, /Pass[\s\S]*"LightMode"="ShadowCaster"/);

  const gdTerrain = readRepo(
    'packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader',
  );
  const gdVert = gdTerrain.slice(
    gdTerrain.indexOf('void vertex()'),
    gdTerrain.indexOf('float ashfoxPomFetch'),
  );
  const gdFrag = gdTerrain.slice(gdTerrain.indexOf('void fragment()'));
  assert.match(gdVert, /vAshfoxMacroVal\s*=/);
  assert.match(gdVert, /vAshfoxTView\s*=/);
  assert.match(gdVert, /vAshfoxAerial\s*=/);
  assert.equal(
    /ashfox_smooth_noise|dFdx|dFdy|cross|inversesqrt|length\(|exp\(|pow\(/.test(gdFrag),
    false,
  );
  assert.match(gdTerrain, /for \(int i = 1; i <= pom_steps; \+\+i\)/);
}

// Execute the emitted UV transform: all quarter turns, mirror and identity,
// and the same linear transform on derivatives without the UV pivot.
{
  const core = readRepo('packages/library/sdk/shader-core/surface.core.glsl');
  const body = /vec2 ashfoxUvLinear\([^)]*\) \{([\s\S]*?)\n\}/.exec(core)?.[1];
  assert.ok(body);
  const js = body
    .replace('vec2 result = uv;', 'let result = { ...uv };')
    .replace(/\buint (\w+) =/g, 'let $1 =')
    .replace(/\b(\d+)u\b/g, '$1');
  type Vec2 = { x: number; y: number };
  const transform = new Function('uv', 'hash', 'mask', 'pivot', 'vec2', js) as (
    uv: Vec2,
    hash: number,
    mask: number,
    pivot: number,
    vec2: (x: number, y: number) => Vec2,
  ) => Vec2;
  const vec2 = (x: number, y: number): Vec2 => ({ x, y });
  const uv = vec2(0.25, 0.125);
  const dx = vec2(0.0625, -0.125);
  const expected = [uv, vec2(0.875, 0.25), vec2(0.75, 0.875), vec2(0.125, 0.75)];
  for (let hash = 0; hash < 8; hash++) {
    assert.deepEqual(transform(uv, hash, 0, 1, vec2), uv);
    assert.deepEqual(transform(uv, hash, 1, 1, vec2), expected[hash & 3]);
    const transformed = transform(uv, hash, 3, 1, vec2);
    const next = transform(vec2(uv.x + dx.x, uv.y + dx.y), hash, 3, 1, vec2);
    const derivative = transform(dx, hash, 3, 0, vec2);
    assert.deepEqual(vec2(next.x - transformed.x, next.y - transformed.y), derivative);
    if (hash & 4) assert.equal(transformed.x, 1 - expected[hash & 3]!.x);
  }
}

// 3. Ground flora vertex distance collapse (95m..130m -> height 0) across all 3 SDKs
{
  assert.match(WORLD_FLORA_FADE_VERT_BODY, /smoothstep\(95\.0,\s*130\.0,/);
  assert.equal(/smoothstep\(26\.0,\s*36\.0,/.test(WORLD_FLORA_FADE_VERT_BODY), false);
  assert.equal(/ashfoxDither|sin\(/.test(WORLD_FLORA_FADE_FRAG_BODY), false);
  const csFoliage = readRepo(
    'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldFoliageMask.shader',
  );
  assert.match(csFoliage, /smoothstep\(95\.0,\s*130\.0,\s*camDist\)/);
  assert.equal(/smoothstep\(26\.0,\s*36\.0,/.test(csFoliage), false);
  assert.match(csFoliage, /vAshfoxAerial\s*=/);
  const gdFoliage = readRepo(
    'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader',
  );
  assert.match(gdFoliage, /flora_freq > 1\.3[\s\S]*smoothstep\(95\.0,\s*130\.0,\s*cam_dist\)/);
  assert.equal(/smoothstep\(26\.0,\s*36\.0,/.test(gdFoliage), false);
  assert.match(gdFoliage, /vAshfoxAerial\s*=/);
  const gdScatter = readRepo(
    'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader',
  );
  assert.match(gdScatter, /vAshfoxAerial\s*=/);

  // Three runtime chunk LOD keeps sibling ground flora visible at 80m & 120m and culls past 132m
  const worldRoot = new THREE.Group();
  const chunk = new THREE.Group();
  chunk.name = 'c_0_0';
  const lod0 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  lod0.name = 'c_0_0_LOD0';
  lod0.userData.ashfoxTier = 0;
  const lod1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  lod1.name = 'c_0_0_LOD1';
  lod1.userData.ashfoxTier = 1;
  const flora = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  flora.name = 'c_0_0_LOD0_flora';
  flora.userData = { ashfoxRole: 'flora_ground', cullDistanceM: 132 };
  chunk.add(lod0, lod1, flora);
  worldRoot.add(chunk);
  const lod = buildChunkLodGroup(chunk)!;
  lod.levels[0]!.distance = 0;
  lod.levels[1]!.distance = 40;
  const meta = {
    cx: 0,
    cz: 0,
    boundsMin: [0, 0, 0] as readonly [number, number, number],
    boundsMax: [64, 16, 64] as readonly [number, number, number],
    heightMin: 0,
    heightMax: 16,
  };
  const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 500);
  cam.position.set(32, 8, -80);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.equal(lod0.visible, false, 'terrain switches to LOD1 at 80m');
  assert.equal(lod1.visible, true, 'LOD1 active at 80m');
  assert.equal(flora.visible, true, 'ground flora remains visible at 80m past 48m LOD0 cutoff');
  cam.position.set(32, 8, -120);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.equal(flora.visible, true, 'ground flora remains visible at 120m inside 95..130m fade');
  cam.position.set(32, 8, -140);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.equal(flora.visible, false, 'ground flora culled beyond 132m');
}

// 4. Procedural sky layers replace the Three.js LUT; retain far-plane z=1.0 LEQUAL.
{
  assert.ok(
    !fs.existsSync(path.join(REPO_ROOT, 'packages/library/sdk/three/core/worldCloudLut.ts')),
  );
  assert.doesNotMatch(WORLD_SKY_FRAGMENT_GLSL, /sampler2D|texture(?:2D)?\(/);
  assert.doesNotMatch(WORLD_SKY_VERTEX_GLSL, /sampler2D|texture(?:2D)?\(/);
  assert.match(WORLD_SKY_VERTEX_GLSL, /vSkyScatter = ashfoxEvalPhysicalSky\(/);
  assert.match(WORLD_SKY_VERTEX_GLSL, /vCloud = ashfoxEvalCloudLayers\(/);
  assert.match(WORLD_SKY_FRAGMENT_GLSL, /col = col \* \(1.0 - vCloud.a\) \+ vCloud.rgb/);
  assert.doesNotMatch(
    generateAllRuntimeSdks(ASSET_IDS).three[0]!.content,
    /CloudLut|CLOUD_LUT|uCloudLut/,
  );
  assert.match(WORLD_SKY_VERTEX_GLSL, /gl_Position\s*=\s*pos\.xyww;/);
  const threeAtmo = readRepo('packages/library/sdk/three/core/worldAtmo.ts');
  assert.match(threeAtmo, /uCloudLayers:\s*\{\s*value:\s*cloudLayers\s*\}/);
  assert.match(threeAtmo, /uCloudAltitude:/);
  assert.match(threeAtmo, /uMieHalo:/);
  assert.match(threeAtmo, /uAlpenglow:/);
  assert.match(threeAtmo, /depthTest:\s*true/);
  assert.match(threeAtmo, /depthWrite:\s*false/);
  assert.match(threeAtmo, /depthFunc:\s*THREE\.LessEqualDepth/);
  assert.match(threeAtmo, /sky\.renderOrder\s*=\s*900/);

  const csSky = readRepo('packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldSky.shader');
  const gdSky = readRepo(
    'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_sky.gdshader',
  );
  assert.match(csSky, /ZWrite Off ZTest LEqual/);
  assert.match(csSky, /o\.pos\s*=\s*o\.pos\.xyww;/);
  for (const [name, skySrc] of [
    ['three', WORLD_SKY_FRAGMENT_GLSL],
    ['unity', csSky],
    ['godot', gdSky],
  ] as const) {
    assert.match(skySrc, /ashfoxEvalPhysicalSky\(/, `${name} sky uses physical sky kernel`);
    assert.match(skySrc, /ashfoxEvalCloudLayers\(/, `${name} sky uses tiered cloud kernel`);
    assert.match(skySrc, /ashfoxEvalSunDisc\(/, `${name} sky uses solar disc kernel`);
  }
}

// 5. Unity v6 SRP Batcher CBUFFER_START(UnityPerMaterial) + multi_compile_instancing + global times
{
  const sdks = generateAllRuntimeSdks(ASSET_IDS);
  const unityShaderNames = [
    'AshfoxCrowdSkin.shader',
    'AshfoxWorldFoliageMask.shader',
    'AshfoxWorldLeafBlock.shader',
    'AshfoxWorldSky.shader',
    'AshfoxWorldTerrainArray.shader',
    'AshfoxWorldWater.shader',
  ];
  for (const rel of unityShaderNames) {
    const src = readRepo(`packages/library/sdk/unity/adapters/v6/shaders/${rel}`);
    assert.match(src, /CBUFFER_START\(UnityPerMaterial\)/, `${rel} missing UnityPerMaterial`);
    assert.match(src, /CBUFFER_END/, `${rel} missing CBUFFER_END`);
    assert.match(
      src,
      /#pragma multi_compile_instancing/,
      `${rel} missing multi_compile_instancing`,
    );
    if (rel === 'AshfoxWorldTerrainArray.shader') {
      assert.equal((src.match(/CBUFFER_START\(UnityPerMaterial\)/g) ?? []).length, 1);
      assert.equal((src.match(/#pragma multi_compile_instancing/g) ?? []).length, 3);
    }
  }
  const csFoliage = sdks.unity.find((f) => f.fileName === 'AshfoxWorldFoliageMask.shader')!.content;
  const csLeaf = sdks.unity.find((f) => f.fileName === 'AshfoxWorldLeafBlock.shader')!.content;
  const csWater = sdks.unity.find((f) => f.fileName === 'AshfoxWorldWater.shader')!.content;
  for (const [name, src, sym] of [
    ['foliage', csFoliage, '_AshfoxFloraTime'],
    ['leaf', csLeaf, '_AshfoxFloraTime'],
    ['water', csWater, '_AshfoxWaterTime'],
  ] as const) {
    const cbuf = /CBUFFER_START\(UnityPerMaterial\)([\s\S]*?)CBUFFER_END/.exec(src)?.[1] ?? '';
    assert.equal(cbuf.includes(sym), false, `${name} ${sym} must stay outside UnityPerMaterial`);
    assert.ok(src.includes(sym), `${name} reads global ${sym}`);
  }
}

// 6. Godot + Unity runtime atmosphere & Cloud LUT uniform parity
{
  const csRuntime = readRepo('packages/library/sdk/unity/adapters/v6/AdapterV6.cs');
  const csSky = readRepo('packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldSky.shader');
  assert.match(csRuntime, /"_CloudLut"/);
  assert.match(csSky, /sampler2D _CloudLut/);

  const gdRuntime = generateAllRuntimeSdks(ASSET_IDS).godot.find(
    (f) => f.fileName === 'ashfox_runtime.gd',
  )!.content;
  const gdSky = readRepo(
    'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_sky.gdshader',
  );
  assert.match(gdRuntime, /"cloud_lut"/);
  assert.match(gdSky, /uniform sampler2D cloud_lut/);

  for (const param of [
    'sun_dir',
    'sun_color',
    'sky_color',
    'horizon_color',
    'fog_color',
    'fog_density',
  ]) {
    assert.match(
      gdRuntime,
      new RegExp(`set_shader_parameter\\("${param}"`),
      `godot runtime must sync ${param} to spatial shaders`,
    );
  }
  const pushMethods = gdRuntime.match(/^\tfunc _push_(?:aerial|wetness)_(?:params|to_list)\b/gm);
  assert.deepEqual(pushMethods?.sort(), [
    '\tfunc _push_aerial_params',
    '\tfunc _push_aerial_to_list',
    '\tfunc _push_wetness_params',
    '\tfunc _push_wetness_to_list',
  ]);
  assert.equal(gdRuntime.match(/var sm: ShaderMaterial = mats\[i\]/g)?.length, 2);
  assert.match(gdRuntime, /_push_aerial_params\(\)/);
  assert.match(gdRuntime, /_push_aerial_to_list\(_terrain_arr_mats\)/);
  assert.match(gdRuntime, /_push_aerial_to_list\(_flora_mats\)/);
  assert.match(gdRuntime, /_push_aerial_to_list\(_water_shader_mats\)/);
  assert.equal(
    (gdRuntime.match(/_apply_aerial_params_to_mat\(/g) ?? []).length >= 5,
    true,
    'godot runtime applies cached aerial uniforms in stage update and material tracking',
  );
}

// 7. Sky & terrain-array shader-core adoption (#356): shared math lives only inside generated blocks
{
  const outsideBlocks = (src: string): string =>
    src.replace(/\/\/ @ashfox:generated-start (\w+)[\s\S]*?\/\/ @ashfox:generated-end \1/g, '');
  const blocks = (src: string): string[] =>
    [...src.matchAll(/\/\/ @ashfox:generated-start (\w+)/g)].map((m) => m[1]!);
  const skies = [
    ['three', 'packages/library/sdk/three/adapters/v185/shaders/worldSky.vert.glsl', 'uHorizon'],
    [
      'godot',
      'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_sky.gdshader',
      'horizon_color',
    ],
    [
      'unity',
      'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldSky.shader',
      '_HorizonColor.rgb',
    ],
  ] as const;
  for (const [name, rel, horizon] of skies) {
    const src = readRepo(rel);
    const host = outsideBlocks(src);
    assert.deepEqual(blocks(src), ['noise', 'sky'], `${name} sky adopts noise + sky blocks`);
    assert.equal(
      /hg_?[pP]hase\s*\(|skyLum|cloudDay|cloud_?[tT]op/.test(host.replace(/ashfoxHgPhase/g, '')),
      false,
    );
    assert.equal(
      /ashfoxFbm2\s*\(|ashfoxValueNoise\s*\(/.test(host),
      false,
      `${name} sky keeps 0 fbm calls`,
    );
    const call = new RegExp(`ashfoxEvalCloudLayers\\([^;]*\\b${horizon.replace('.', '\\.')},`);
    assert.match(host, call, `${name} sky darkens night clouds from the horizon luminance`);
  }
  const terrains = [
    ['three', 'packages/library/sdk/three/adapters/v185/shaders/worldPom.glsl', []],
    [
      'three-aerial',
      'packages/library/sdk/three/adapters/v185/shaders/worldAerial.glsl',
      ['noise', 'surface', 'terrainPom', 'sky', 'aerial', 'noise', 'wetness'],
    ],
    [
      'godot',
      'packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader',
      ['noise', 'surface', 'terrainPom', 'aerial', 'wetness'],
    ],
    [
      'unity',
      'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader',
      ['noise', 'surface', 'terrainPom', 'aerial', 'wetness'],
    ],
  ] as const;
  for (const [name, rel, expected] of terrains) {
    const src = readRepo(rel);
    const host = outsideBlocks(src);
    assert.deepEqual(blocks(src), [...expected], `${name} adopts ${expected.join(' + ')}`);
    assert.equal(
      /ashfox_?[cC]ell_?[hH]ash\s*\(|ashfox_?[sS]mooth_?[nN]oise\s*\(|0\.0024, 0\.0034|m4 \* 0\.42/.test(
        host,
      ),
      false,
      `${name} keeps no duplicated macro-noise or aerial bodies outside markers`,
    );
  }
}

console.log(
  'sdkshader5x: frequency-domain shader law, procedural clouds, and Unity CBuffer verified',
);
