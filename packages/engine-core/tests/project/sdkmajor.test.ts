import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as THREE from 'three';
import ts from 'typescript';
import {
  LATEST_SDK_MAJOR,
  SUPPORTED_SDK_MAJORS,
  generateRuntimeSdk,
  parseSdkTargetSpec,
} from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

// 1. Major-version registry & fail-closed contract.
assert.deepEqual(SUPPORTED_SDK_MAJORS, {
  three: ['v185'],
  unity: ['v6'],
  godot: ['v4'],
});
assert.deepEqual(LATEST_SDK_MAJOR, { three: 'v185', unity: 'v6', godot: 'v4' });
assert.deepEqual(parseSdkTargetSpec('three'), {
  target: 'three',
  major: 'v185',
});
assert.deepEqual(parseSdkTargetSpec('three@v185'), {
  target: 'three',
  major: 'v185',
});
assert.deepEqual(parseSdkTargetSpec('unity@v6'), {
  target: 'unity',
  major: 'v6',
});
assert.deepEqual(parseSdkTargetSpec('godot@v4'), {
  target: 'godot',
  major: 'v4',
});
assert.equal(generateRuntimeSdk('three@v185')[0]!.fileName, 'ashfox-three.ts');
assert.equal(generateRuntimeSdk('unity@v6').length, 14);
assert.equal(generateRuntimeSdk('godot@v4').length, 4);

for (const bad of ['unity@v5', 'godot@v3', 'three@v150', 'three@', 'unknown@v1']) {
  assert.throws(() => parseSdkTargetSpec(bad), /Unsupported/);
  assert.throws(() => generateRuntimeSdk(bad), /Unsupported/);
}

// 2. Death clip auto-lookup widens to authored variants across all 3 engines (#1286).
const unity = generateRuntimeSdk('unity@v6');
const csActor = unity.find((f) => f.fileName === 'AshfoxAssetActor.cs')!.content;
assert.match(csActor, /FindDeathClip/);
assert.match(csActor, /fall_dead/);

const godot = generateRuntimeSdk('godot@v4');
const gdActor = godot.find((f) => f.fileName === 'ashfox_actor.gd')!.content;
assert.match(gdActor, /_find_death_clip/);
assert.match(gdActor, /fall_dead/);

const loadThreeSdkModule = (): Record<string, unknown> => {
  const [{ content }] = generateRuntimeSdk('three@v185');
  const transpiled = ts.transpileModule(content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', transpiled)(
    mod,
    mod.exports,
    createRequire(__filename),
  );
  return mod.exports;
};

const runDeathClipDiscoveryTest = async (sdkMod: Record<string, unknown>): Promise<void> => {
  const createRuntime = sdkMod.createAshfoxRuntime as (opts: Record<string, unknown>) => {
    spawn(
      id: string,
      opts: { world: typeof dryWorld },
    ): Promise<{ die(clip?: string): THREE.AnimationAction | null }>;
    dispose(): void;
  };
  for (const clipName of ['biped_death_front', 'quad_death']) {
    const mockGlb = {
      scene: new THREE.Group(),
      animations: [new THREE.AnimationClip(clipName, 0.8, [])],
    };
    const loader = {
      setMeshoptDecoder: () => loader,
      register: () => loader,
      loadAsync: async () => mockGlb,
    };
    const manifest: RuntimeManifestFixture = {
      assets: [{ id: 'mob', kind: 'model', model: `${clipName}.glb` }],
    };
    const rt = createRuntime({
      scene: new THREE.Scene(),
      manifest: gameWireFixture(manifest.assets),
      loader,
    });
    const actor = await rt.spawn('mob', { world: dryWorld });
    const action = actor.die();
    assert.equal(action?.getClip().name, clipName, `actor.die() matched ${clipName}`);
    rt.dispose();
  }
};

// 3. Rebinding bindWorldRootPom across two world roots sharing a material patches shader strictly once.
const runPomRebindTest = (sdkMod: Record<string, unknown>): void => {
  const bindWorldRootPom = sdkMod.bindWorldRootPom as (
    root: THREE.Object3D,
    worldRoot?: THREE.Object3D | null,
  ) => void;
  const atlas = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
  const sharedMat = new THREE.MeshPhysicalMaterial({ map: atlas });
  sharedMat.userData.ashfoxTerrainArray = {
    cols: 2,
    rows: 1,
    pomDepthM: [0.03, 0.03],
    layerCount: 2,
    tilePx: 2,
  };
  let baseCompileCount = 0;
  sharedMat.customProgramCacheKey = () => 'baseKey';
  sharedMat.onBeforeCompile = () => {
    baseCompileCount += 1;
  };
  const rootA = new THREE.Group();
  rootA.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sharedMat));
  const rootB = new THREE.Group();
  rootB.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sharedMat));

  bindWorldRootPom(rootA, rootA);
  const arrA = sharedMat.userData.__ashfoxTerrainArr;
  bindWorldRootPom(rootB, rootB);
  const arrB = sharedMat.userData.__ashfoxTerrainArr;
  assert.ok(arrA && arrB && arrA !== arrB, 'distinct DataArrayTextures per world root');
  assert.equal(sharedMat.customProgramCacheKey(), 'baseKey|terrainArr');

  const fakeShader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: '#include <common>\n#include <worldpos_vertex>\nvoid main() {\n}',
    fragmentShader:
      '#include <common>\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>\nvoid main() {\n}',
  };
  sharedMat.onBeforeCompile(fakeShader as never, {} as THREE.WebGLRenderer);
  assert.equal(baseCompileCount, 1);
  assert.equal(fakeShader.uniforms.uAshfoxTerrainBaseArr?.value, arrB);
  const declMatches =
    fakeShader.fragmentShader.match(
      /uniform\s+highp\s+sampler2DArray\s+uAshfoxTerrainBaseArr\b/g,
    ) ?? [];
  assert.equal(declMatches.length, 1, 'shader patched once without duplicate sampler2DArray decl');
};

// 4. Phase 4 (#358): Godot & Unity Layer 2 core/ + Layer 3 adapters/{v4,v6}/ split invariants.
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const countLines = (rel: string): number =>
  fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split('\n').length;

assert.equal(fs.existsSync(path.join(REPO_ROOT, 'packages/library/sdk/godot/v4')), false);
assert.equal(fs.existsSync(path.join(REPO_ROOT, 'packages/library/sdk/unity/v6')), false);

const gdSources = (folder: string) => {
  const dir = 'packages/library/sdk/godot/' + folder;
  return fs
    .readdirSync(path.join(REPO_ROOT, dir))
    .filter((name) => name.endsWith('.gd'))
    .map((name) => dir + '/' + name);
};
const godotCoreFiles = gdSources('core');
const godotAdapters = gdSources('adapters/v4');
for (const file of [...godotCoreFiles, ...godotAdapters]) assert.ok(countLines(file) <= 500, file);
const godotCoreLoc = godotCoreFiles.reduce((sum, rel) => sum + countLines(rel), 0);
const godotAdapterLoc = godotAdapters.reduce((sum, rel) => sum + countLines(rel), 0);
assert.ok(
  godotAdapterLoc / (godotCoreLoc + godotAdapterLoc) <= 0.15,
  `Godot v4 adapter bridge must stay <= 15% of Godot SDK LOC (${godotAdapterLoc}/${godotCoreLoc + godotAdapterLoc})`,
);

const unityCoreDir = 'packages/library/sdk/unity/core';
const unityCoreFiles = fs
  .readdirSync(path.join(REPO_ROOT, unityCoreDir))
  .filter((name) => name.endsWith('.cs'))
  .map((name) => unityCoreDir + '/' + name);
for (const file of unityCoreFiles) assert.ok(countLines(file) <= 500, file);
const unityCoreLoc = unityCoreFiles.reduce((sum, rel) => sum + countLines(rel), 0);
const unityAdapterDir = 'packages/library/sdk/unity/adapters/v6';
const unityAdapterLoc = fs
  .readdirSync(path.join(REPO_ROOT, unityAdapterDir))
  .filter((name) => name.endsWith('.cs'))
  .reduce((sum, name) => sum + countLines(unityAdapterDir + '/' + name), 0);
assert.ok(
  unityAdapterLoc / (unityCoreLoc + unityAdapterLoc) <= 0.15,
  `Unity v6 adapter bridge must stay <= 15% of Unity SDK LOC (${unityAdapterLoc}/${unityCoreLoc + unityAdapterLoc})`,
);

// Layer 2 core must remain free of version-specific rendering/binding APIs owned by Layer 3 adapters.
const GODOT_FORBIDDEN_CORE_API =
  /\bset_shader_parameter\s*\(|SubViewport\.(?:UPDATE_|new\b)|render_target_update_mode|\benv\.fog_(?:enabled|light_color|density)\b/;
for (const rel of godotCoreFiles) {
  const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  assert.doesNotMatch(
    src,
    GODOT_FORBIDDEN_CORE_API,
    `${rel} must delegate version-specific Godot rendering/binding APIs to Layer 3 adapter`,
  );
}
const godotAdapterSrc = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/library/sdk/godot/adapters/v4/adapter_v4.gd'),
  'utf8',
);
assert.match(godotAdapterSrc, /set_shader_parameter\s*\(/);
assert.doesNotMatch(godotAdapterSrc, /SubViewport\.UPDATE_ONCE/);
assert.doesNotMatch(godotAdapterSrc, /SubViewport\.UPDATE_DISABLED/);

const UNITY_FORBIDDEN_CORE_API =
  /\bShader\.SetGlobal|\bRenderSettings\.|\bMaterialPropertyBlock\b|\bGraphics\.DrawMeshInstanced\b|\bQualitySettings\.|\bDynamicGI\./;
for (const rel of unityCoreFiles) {
  const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  assert.doesNotMatch(
    src,
    UNITY_FORBIDDEN_CORE_API,
    `${rel} must delegate version-specific Unity rendering/binding/draw APIs to Layer 3 adapter`,
  );
}
const unityAdapterSrc = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/library/sdk/unity/adapters/v6/AdapterV6.cs'),
  'utf8',
);
assert.match(unityAdapterSrc, /\bShader\.SetGlobal/);
assert.match(unityAdapterSrc, /\bRenderSettings\./);
assert.match(unityAdapterSrc, /\bMaterialPropertyBlock\b/);
assert.match(unityAdapterSrc, /\bGraphics\.DrawMeshInstanced\b/);

for (const file of [...godot, ...unity]) {
  assert.doesNotMatch(
    file.content,
    /@ashfox:(?:adapter-|water-|crowd-core|world-batch|world-wire|tuning|shaders|offhand-ik)/,
    `${file.fileName} must not leak unresolved composition markers`,
  );
}
const gdRuntime = godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
const csRuntime = unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
for (const sym of ['func set_time_stage(', 'func set_weather(', 'func _bind_ssr(']) {
  assert.ok(gdRuntime.includes(sym), `composed ashfox_runtime.gd includes ${sym}`);
}
for (const sym of [
  'public AshfoxWorldTimeStage SetTimeStage(',
  'public AshfoxWorldWeatherPreset SetWeather(',
  'public void ConfigureWorldPostVolume(',
]) {
  assert.ok(csRuntime.includes(sym), `composed AshfoxRuntime.cs includes ${sym}`);
}

const p = (async () => {
  const sdkMod = loadThreeSdkModule();
  await runDeathClipDiscoveryTest(sdkMod);
  runPomRebindTest(sdkMod);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(p);
