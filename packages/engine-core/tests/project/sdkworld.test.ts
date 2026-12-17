import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateAllRuntimeSdks, generateRuntimeSdk, parseWorldSource } from '../../src';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { rollWorldEncounter } from '../../src/sdk/encounterRoll';
import { livestockEntries, livestockImports } from '../support/livestock';
import { realNpcLoader } from '../support/npckit';
import { compileTestWorld } from '../support/world';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const WORLD_SOURCE = `ashfox 1
world skyward_vale {
${livestockImports}
  import "../structures/tavern.ashfox" as tavern;
  terrain {
    size = 128u; chunk_size = 64u; streaming = true;
    sea_level = 0; ocean_floor = -16; seed = 21;
    erosion { hydraulic = 0.35; thermal = 0.25; }
    hydrology { rivers = 2; lakes = true; }
  }
  look {
    preset = golden_hour;
    clouds { altitude = 72; coverage = 0.4; }
    valley_mist { altitude = 12; density = 0.3; }
  }
  region central {
    landform = basin; at = (0, 0); radius = 60; elevation = 52; climate = temperate; blend = 12;
  }
  settlement haven {
    at = (-26, 20); radius = 12; safe_zone = 16;
    flatten { blend = 8; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { use inn : tavern { offset = (0, 0, 0); facing = south; } }
  }
  road high_road {
    from = haven; to = (28, -20); width = 4; max_slope = 0.3; surface = cobble;
  }
  landmark watch_spire {
    kind = lighthouse; at = (0, -28); elevation = 36; visibility_from = [(-26, 20)];
  }
  zone frost_hollow {
    bounds = ((-8, -8), (24, 24)); danger = 2; patrol_routes = [[(4, 4), (16, 12)]];
    encounter {
      cooldown = 30; max_active = 4;
      entry timber_wolf { weight = 2; count = (6, 10); time = night; crowd = 3; }
      entry brown_bear { weight = 1; count = (6, 10); time = day; }
    }
  }
}`;

const compileStrictThree = (code: string, tempDir: string): string => {
  const tsPath = path.join(tempDir, 'ashfox-three.ts');
  fs.writeFileSync(tsPath, code, 'utf8');
  const opts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    noImplicitAny: true,
    strictNullChecks: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    baseUrl: REPO_ROOT,
    paths: {
      three: ['node_modules/@types/three/index.d.ts'],
      'three/examples/jsm/loaders/GLTFLoader.js': [
        'node_modules/@types/three/examples/jsm/loaders/GLTFLoader.d.ts',
      ],
      'three/examples/jsm/libs/meshopt_decoder.module.js': [
        'node_modules/@types/three/examples/jsm/libs/meshopt_decoder.module.d.ts',
      ],
      'three/examples/jsm/csm/CSM.js': ['node_modules/@types/three/examples/jsm/csm/CSM.d.ts'],
      'three/examples/jsm/postprocessing/*': [
        'node_modules/@types/three/examples/jsm/postprocessing/*',
      ],
      'meshoptimizer/decoder': ['node_modules/meshoptimizer/meshopt_decoder.d.ts'],
    },
  };
  const prog = ts.createProgram([tsPath], opts);
  const diags = ts.getPreEmitDiagnostics(prog);
  assert.equal(
    diags.length,
    0,
    diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'),
  );
  return ts.transpileModule(code, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
};

const runThreeWorldRuntimeTest = async (
  jsCode: string,
  manifest: RuntimeManifestFixture,
): Promise<void> => {
  const product = compileTestWorld(parseWorldSource(WORLD_SOURCE, 'assets/worlds/skyward.ashfox'));
  const bundle = buildWorldGltfBundle(product);
  const mod = { exports: {} as Record<string, unknown> };
  const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  new Function('exports', 'require', 'module', jsCode)(mod.exports, repoRequire, mod);

  const createAshfoxRuntime = mod.exports.createAshfoxRuntime as (
    opts: Record<string, unknown>,
  ) => {
    loadWorld: (idOrUrl: string) => Promise<{
      id: string;
      root: THREE.Group;
      canopy?: THREE.Object3D;
      activeTimeStage: string;
      activeWeather: string;
      streamAround: (pos: readonly [number, number, number], radius?: number) => Promise<unknown[]>;
      loadChunk: (
        cx: number,
        cz: number,
      ) => Promise<
        | {
            cx: number;
            cz: number;
            meta: {
              boundsMin: readonly [number, number, number];
              boundsMax: readonly [number, number, number];
            };
            lod?: THREE.LOD;
            navBytes?: Uint8Array;
          }
        | undefined
      >;
      unloadChunk: (cx: number, cz: number) => boolean;
      getLoadedChunks: () => { cx: number; cz: number; root: THREE.Object3D; lod?: THREE.LOD }[];
      setTimeStage: (stage: string) => { stage: string } | undefined;
      setWeather: (
        preset: string,
      ) => { preset: string; fogMultiplier: number; windSpeed: number } | undefined;
      getActiveNightLights: () => unknown[];
      findPath: (
        a: readonly [number, number],
        b: readonly [number, number],
      ) => {
        found: boolean;
        nodeIds: string[];
      };
      isWalkableAt: (wx: number, wz: number) => boolean | undefined;
      zonesAt: (wx: number, wz: number) => { name: string }[];
      rollEncounter: (
        zone: string,
        seed: number,
        time?: 'day' | 'night' | 'any',
      ) => { model: string; count: number } | null;
      updateFlora: (dt: number) => void;
      dispose: () => void;
    }>;
    dispose: () => void;
  };
  const base = 'assets/skyward/';
  const npcs = await realNpcLoader(livestockEntries.map(({ name }) => name));
  const mockFiles = new Map<string, Uint8Array | string>([
    [`${base}skyward_vale.world.json`, bundle.manifestJson],
    [`${base}world_horizon.glb`, bundle.horizonGlbBytes],
    ...(bundle.canopyGlbBytes ? [[`${base}world_canopy.glb`, bundle.canopyGlbBytes] as const] : []),
  ]);
  for (const ch of bundle.chunks) {
    mockFiles.set(`${base}${ch.glbPath}`, ch.glbBytes);
    mockFiles.set(`${base}${ch.navBinPath}`, ch.navBinBytes);
    mockFiles.set(`${base}${ch.heightBinPath}`, ch.heightBinBytes);
  }
  const requestedUrls: string[] = [];
  const mockFetch = async (url: string): Promise<Response> => {
    requestedUrls.push(url);
    const clean = url.split('?')[0]!;
    if (clean.startsWith(`${base}npcs/`)) return npcs.fetchFn(clean.slice(base.length));
    const val = mockFiles.get(clean);
    if (val === undefined) return new Response(null, { status: 404 });
    if (clean.endsWith('c_1_1.nav.bin')) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => {
          throw new Error('simulated sidecar read abort');
        },
      } as unknown as Response;
    }
    const bytes = typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val);
    return new Response(bytes, { status: 200 });
  };
  let disposedGeoms = 0;
  const mockLoader = {
    loadAsync: async (url: string) => {
      requestedUrls.push(url);
      const clean = url.split('?')[0]!;
      if (clean.startsWith(`${base}npcs/`)) return npcs.acquire(clean.slice(base.length));
      assert.ok(mockFiles.has(clean), `unexpected glb load: ${url}`);
      const g = new THREE.Group();
      const mkMesh = (suffix: string) => {
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const origDispose = geom.dispose.bind(geom);
        geom.dispose = () => {
          disposedGeoms += 1;
          origDispose();
        };
        const m = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
        m.name = `${path.basename(clean, '.glb')}_${suffix}`;
        return m;
      };
      if (clean.endsWith('world_horizon.glb')) {
        // One quad per 64 m chunk footprint of the 128 m world, as the exporter tiles it.
        const pos: number[] = [];
        const idx: number[] = [];
        for (const [x0, z0] of [
          [-64, -64],
          [0, -64],
          [-64, 0],
          [0, 0],
        ] as const) {
          const b = pos.length / 3;
          pos.push(x0 + 1, 0, z0 + 1, x0 + 63, 0, z0 + 1, x0 + 63, 0, z0 + 63, x0 + 1, 0, z0 + 63);
          idx.push(b, b + 2, b + 1, b, b + 3, b + 2);
        }
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        geom.setIndex(idx);
        const origDispose = geom.dispose.bind(geom);
        geom.dispose = () => {
          disposedGeoms += 1;
          origDispose();
        };
        g.add(new THREE.Mesh(geom, new THREE.MeshBasicMaterial()));
        return { scene: g, animations: [] };
      }
      // Chunk GLBs declare LOD distances on the owning node (node 0), not on the scene.
      const owner = new THREE.Group();
      owner.userData = { ashfoxLod: { distances: [0, 96, 240] } };
      const lod0 = mkMesh('LOD0');
      lod0.userData.ashfoxTier = 0;
      const lod1 = mkMesh('LOD1');
      lod1.userData.ashfoxTier = 1;
      const mkMeshMat = (matName: string, name: string, amp: number, freq?: number): THREE.Mesh => {
        const m = new THREE.MeshStandardMaterial({ name: matName });
        m.userData = {
          ashfoxFlora: {
            windSway: true,
            swayAmplitude: amp,
            ...(freq ? { swayFrequency: freq } : {}),
          },
        };
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), m);
        mesh.name = name;
        mesh.castShadow = true;
        return mesh;
      };
      lod0.add(
        mkMeshMat('world_flora_mask', `${path.basename(url, '.glb')}_LOD0_flora`, 0.14, 1.6),
      );
      owner.add(
        lod0,
        lod1,
        mkMeshMat('world_scatter', 'scatter_pine_trunk', 0.1),
        mkMeshMat('world_leaf_block', 'scatter_pine_leaf', 0.1),
      );
      g.add(owner);
      return { scene: g, animations: [] };
    },
  };
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    manifest: gameWireFixture(manifest.assets),
    loader: mockLoader,
    fetchFn: mockFetch,
  });

  const world = await runtime.loadWorld('world.skyward');
  assert.equal(world.id, 'skyward_vale');
  assert.ok(world.canopy, 'expected world_canopy to attach');
  assert.ok(scene.children.includes(world.root));

  const horizonMesh = world.root.getObjectByName('world_horizon')!.children[0] as THREE.Mesh;
  assert.equal(horizonMesh.geometry.drawRange.count, 24, 'no chunk loaded: full horizon draws');
  const streamed = await world.streamAround([-26, 10, 20], 48);
  assert.ok(streamed.length >= 1, 'expected nearby chunks streamed');
  assert.ok(world.getLoadedChunks().length >= 1);
  assert.equal(typeof world.isWalkableAt(-26, 20), 'boolean');

  // Verify chunk LOD is centered at chunk world bounds while level meshes retain world origin
  const sidecarFailChunk = await world.loadChunk(1, 1);
  assert.ok(sidecarFailChunk, 'chunk must still load when optional sidecar body read fails');
  assert.equal(sidecarFailChunk.navBytes, undefined);
  assert.ok(sidecarFailChunk.lod, 'chunk must expose THREE.LOD');
  world.root.updateMatrixWorld(true);
  const lodWorldPos = new THREE.Vector3();
  const levelWorldPos = new THREE.Vector3();
  sidecarFailChunk.lod.getWorldPosition(lodWorldPos);
  sidecarFailChunk.lod.levels[0]!.object.getWorldPosition(levelWorldPos);
  const expectedCenterX =
    (sidecarFailChunk.meta.boundsMin[0] + sidecarFailChunk.meta.boundsMax[0]) * 0.5;
  const expectedCenterY =
    (sidecarFailChunk.meta.boundsMin[1] + sidecarFailChunk.meta.boundsMax[1]) * 0.5;
  const expectedCenterZ =
    (sidecarFailChunk.meta.boundsMin[2] + sidecarFailChunk.meta.boundsMax[2]) * 0.5;
  assert.ok(Math.abs(lodWorldPos.x - expectedCenterX) < 1e-3);
  assert.ok(Math.abs(lodWorldPos.z - expectedCenterZ) < 1e-3);
  assert.ok(levelWorldPos.length() < 1e-3, 'LOD level mesh must keep world origin');
  // #R6-18: the horizon never draws under a streamed chunk, and comes back when it unloads.
  const drawnHorizonCells = (): Set<string> => {
    const idx = horizonMesh.geometry.index!;
    const p = horizonMesh.geometry.getAttribute('position');
    const cells = new Set<string>();
    for (let i = 0; i < horizonMesh.geometry.drawRange.count; i += 1) {
      const v = idx.getX(i);
      cells.add(`${Math.floor((p.getX(v) + 64) / 64)}_${Math.floor((p.getZ(v) + 64) / 64)}`);
    }
    return cells;
  };
  for (const c of world.getLoadedChunks()) {
    assert.ok(!drawnHorizonCells().has(`${c.cx}_${c.cz}`), `horizon drawn under ${c.cx}_${c.cz}`);
  }
  assert.equal(drawnHorizonCells().size, 4 - world.getLoadedChunks().length);
  // #R6-19: LOD switches on the distance to the chunk bounds, not to its centre. 70 m outside the
  // +x edge is 102 m from the centre (past the 96 m LOD1 switch) but only 70 m from the bounds.
  const lodCam = new THREE.PerspectiveCamera();
  lodCam.position.set(sidecarFailChunk.meta.boundsMax[0] + 70, expectedCenterY, expectedCenterZ);
  lodCam.updateMatrixWorld(true);
  sidecarFailChunk.lod.update(lodCam);
  assert.equal(sidecarFailChunk.lod.levels[0]!.object.visible, true, 'LOD0 within 96 m of bounds');
  assert.equal(sidecarFailChunk.lod.levels[1]!.object.visible, false);
  lodCam.position.x += 30;
  lodCam.updateMatrixWorld(true);
  sidecarFailChunk.lod.update(lodCam);
  assert.equal(sidecarFailChunk.lod.levels[1]!.object.visible, true, 'LOD1 past 96 m of bounds');
  assert.deepEqual(
    sidecarFailChunk.lod.levels.map((lv) => lv.distance),
    [0, 96],
  );
  assert.equal(world.activeTimeStage, 'golden_hour');
  assert.equal(world.setTimeStage('night')?.stage, 'night');
  assert.equal(world.setWeather('snowstorm'), undefined, 'temperate world ships no snowstorm');
  assert.equal(world.setWeather('rain')?.preset, 'rain');
  if (!(scene.fog instanceof THREE.FogExp2)) assert.fail('expected FogExp2');
  assert.ok(world.getActiveNightLights().length >= 2);

  // Replacing the active world state (as observation look switches do) updates setWeather() immediately.
  const originalMeta = world.root.userData.worldMeta as {
    worldState: {
      timeStages: readonly { stage: string; fogDensity: number }[];
      weatherPresets: readonly {
        preset: string;
        fogMultiplier: number;
        windSpeed: number;
        precipKind: string;
        precipIntensity?: number;
      }[];
    };
  };
  const baseClear = originalMeta.worldState.weatherPresets.find((w) => w.preset === 'clear')!;
  const nightFog = originalMeta.worldState.timeStages.find((s) => s.stage === 'night')!.fogDensity;
  world.root.userData.worldMeta = {
    ...originalMeta,
    worldState: {
      ...originalMeta.worldState,
      weatherPresets: [
        { ...baseClear, fogMultiplier: 1.25, windSpeed: 1.5 },
        {
          ...baseClear,
          preset: 'snowstorm',
          fogMultiplier: 2.1,
          windSpeed: 5.5,
          precipKind: 'snow',
          precipIntensity: 0.9,
        },
      ],
    },
  };
  assert.equal(
    world.setWeather('rain'),
    undefined,
    'active state replacement drops presets absent from the new state',
  );
  const lookedSnow = world.setWeather('snowstorm');
  assert.equal(lookedSnow?.preset, 'snowstorm', 'active state replacement exposes added snowstorm');
  assert.equal(world.activeWeather, 'snowstorm');
  assert.ok(Math.abs(scene.fog.density - nightFog * 2.1) < 1e-9);
  const lookedClear = world.setWeather('clear');
  assert.equal(
    lookedClear?.fogMultiplier,
    1.25,
    'active state replacement supersedes manifest preset values',
  );
  assert.ok(Math.abs(scene.fog.density - nightFog * 1.25) < 1e-9);
  world.root.userData.worldMeta = originalMeta;
  assert.equal(world.setWeather('snowstorm'), undefined, 'restored state drops snowstorm');
  assert.equal(world.setWeather('rain')?.preset, 'rain', 'restored state restores rain');

  const nav = world.findPath([-26, 20], [28, -20]);
  assert.equal(nav.found, true);
  assert.ok(nav.nodeIds.length >= 2);
  assert.equal(world.zonesAt(8, 8)[0]?.name, 'frost_hollow');
  const nightRoll = world.rollEncounter('frost_hollow', 7, 'night');
  assert.equal(nightRoll?.model, 'timber_wolf');
  assert.equal(nightRoll?.count, 3);
  const dayRoll = world.rollEncounter('frost_hollow', 7, 'day');
  assert.equal(dayRoll?.model, 'brown_bear');
  assert.equal(dayRoll?.count, 4);
  // The shipped Three.js roll is the reference roll, draw for draw.
  const hollow = JSON.parse(bundle.manifestJson).zones.find(
    (z: { name: string }) => z.name === 'frost_hollow',
  );
  for (let seed = -20; seed < 120; seed += 1) {
    for (const time of ['any', 'day', 'night'] as const) {
      assert.deepEqual(
        world.rollEncounter('frost_hollow', seed, time),
        rollWorldEncounter(hollow, seed, time),
        `roll parity seed=${seed} time=${time}`,
      );
    }
  }

  const beforeDispose = disposedGeoms;
  const secondWorld = await runtime.loadWorld('world.skyward');
  await secondWorld.loadChunk(0, 0);
  const firstMesh = world.root.getObjectByName('c_0_0_LOD0_flora') as THREE.Mesh | undefined;
  const secondMesh = secondWorld.root.getObjectByName('c_0_0_LOD0_flora') as THREE.Mesh | undefined;
  const firstMat = firstMesh?.material as THREE.MeshStandardMaterial | undefined;
  const secondMat = secondMesh?.material as THREE.MeshStandardMaterial | undefined;
  assert.ok(firstMesh && secondMesh, 'both loaded worlds mount flora meshes');
  assert.equal(firstMesh.castShadow, false, 'Three flora castShadow = false');
  assert.equal(firstMesh.receiveShadow, true, 'Three flora receiveShadow = true');
  assert.equal(secondMesh.castShadow, false);
  assert.equal(secondMesh.receiveShadow, true);
  assert.ok(firstMat && secondMat, 'both loaded worlds attach cloned flora materials');
  assert.notEqual(firstMat, secondMat, 'each world handle owns its own cloned flora material');
  let secondDisposed = false;
  const origMatDispose = secondMat.dispose.bind(secondMat);
  secondMat.dispose = () => {
    secondDisposed = true;
    origMatDispose();
  };
  const extractTimeUniform = (mat: THREE.Material): { value: number } => {
    const shader = {
      uniforms: {} as Record<string, { value: number }>,
      vertexShader: '#include <begin_vertex>',
    };
    mat.onBeforeCompile(
      shader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    return shader.uniforms.uFloraTime!;
  };
  const firstTime = extractTimeUniform(firstMat);
  const secondTime = extractTimeUniform(secondMat);
  const chunk0 = world.getLoadedChunks()[0]!;
  const pineTrunk = chunk0.root.getObjectByName('scatter_pine_trunk') as THREE.Mesh;
  const pineLeaf = chunk0.root.getObjectByName('scatter_pine_leaf') as THREE.Mesh;
  assert.ok(pineTrunk?.castShadow, 'opaque world_scatter inner core & trunk castShadow = true');
  assert.ok(
    pineTrunk.customDepthMaterial instanceof THREE.MeshDepthMaterial,
    'swaying shadow depth mat',
  );
  assert.ok(pineLeaf && pineLeaf.castShadow, 'MASK world_leaf_block castShadow = true');
  assert.ok(
    pineLeaf.customDepthMaterial instanceof THREE.MeshDepthMaterial,
    'MASK world_leaf_block binds swaying cutout shadow depth mat',
  );
  const pineTrunkTime = extractTimeUniform(pineTrunk.material as THREE.MeshStandardMaterial);
  const pineDepthTime = extractTimeUniform(pineTrunk.customDepthMaterial);
  const pineLeafBlockTime = extractTimeUniform(pineLeaf.material as THREE.MeshStandardMaterial);
  world.updateFlora(1.25);
  secondWorld.updateFlora(3.5);
  assert.equal(firstTime.value, 1.25);
  assert.equal(pineTrunkTime.value, 1.25);
  assert.equal(pineDepthTime.value, 1.25);
  assert.equal(pineLeafBlockTime.value, 1.25);
  assert.equal(secondTime.value, 3.5);
  secondWorld.dispose();
  assert.equal(secondDisposed, true, 'disposing world disposes cloned flora materials');
  world.updateFlora(0.75);
  assert.equal(firstTime.value, 2.0, 'disposing one world handle does not freeze another');
  assert.equal(pineDepthTime.value, 2.0, 'customDepthMaterial stays synced with uFloraTime');

  const firstChunk = world.getLoadedChunks()[0]!;
  assert.equal(world.unloadChunk(firstChunk.cx, firstChunk.cz), true);
  assert.ok(drawnHorizonCells().has(`${firstChunk.cx}_${firstChunk.cz}`), 'horizon returns');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(disposedGeoms > beforeDispose, 'unloading chunk reclaims template GPU resources');
  world.dispose();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(disposedGeoms >= beforeDispose + 4, 'disposing world reclaims horizon and canopy');
  assert.equal(scene.children.includes(world.root), false);

  // Verify ?v=<hash> query propagates onto horizon, chunks, and .nav.bin/.height.bin sidecars.
  const versioned = await runtime.loadWorld(`${base}skyward_vale.world.json?v=ver123456`);
  await versioned.loadChunk(0, 0);
  const loadedV = requestedUrls.filter((u) => u.includes('?v=ver123456'));
  const sidecars = [
    'world_horizon.glb',
    'chunks/c_0_0.glb',
    'chunks/c_0_0.height.bin',
    'chunks/c_0_0.nav.bin',
  ];
  for (const f of sidecars) assert.ok(loadedV.some((u) => u.endsWith(`${f}?v=ver123456`)));
  versioned.dispose();

  runtime.dispose();
};

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-world-'));
const manifest: RuntimeManifestFixture = {
  assets: [
    {
      id: 'world.skyward',
      kind: 'world',
      meta: 'assets/skyward/skyward_vale.world.json',
    },
  ],
};

const sdks = generateAllRuntimeSdks(manifest.assets.map((asset) => asset.id));
assert.equal(sdks.three.length, 1);
const jsCode = compileStrictThree(
  generateRuntimeSdk(
    'three',
    manifest.assets.map((asset) => asset.id),
  )[0]!.content,
  temp,
);

const unitySrc = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
assert.equal((unitySrc.match(/\{/g) ?? []).length, (unitySrc.match(/\}/g) ?? []).length);
const uToks =
  'LoadWorldFromJson,class AshfoxWorldHandle,IsWalkableAt,IndexWorldSpawnPoints,RollEncounter,IndexAndShareScopeRenderers,world_leaf_block,ShadowCastingMode.Off,receiveShadows = true,UpdateFlora,DisposeWorlds';
for (const s of uToks.split(',')) assert.ok(unitySrc.includes(s), `Unity SDK missing ${s}`);
const unityFoliageSh = sdks.unity.find((f) => f.fileName === 'AshfoxWorldFoliageMask.shader')!;
assert.match(unityFoliageSh.content, /Shader "Ashfox\/WorldFoliageMask"/);
assert.match(unityFoliageSh.content, /ashfoxFloraWindDisp\(v\.uv1/);
const godotSrc = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
const gToks =
  'class AshfoxWorldHandle:,func load_world(,func is_walkable_at(,spawnPoints,func roll_encounter(,func _index_and_share_scope(,world_leaf_block,SHADOW_CASTING_SETTING_OFF,func update_flora(';
for (const s of gToks.split(',')) assert.ok(godotSrc.includes(s), `Godot SDK missing ${s}`);

const p = runThreeWorldRuntimeTest(jsCode, manifest).finally(() =>
  fs.rmSync(temp, { recursive: true, force: true }),
);
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(p);
