import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  generateAllRuntimeSdks,
  generateRuntimeSdk,
  parseWorldSource,
  type SdkManifestInput,
} from '../../src';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { rollWorldEncounter } from '../../src/sdk/encounterRoll';
import { compileTestWorld } from '../support/world';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const WORLD_SOURCE = `ashfox 1
world skyward_vale {
  import "./tavern.ashfox" as tavern;
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 21;
    erosion { hydraulic = 0.35; thermal = 0.25; }
    hydrology { rivers = 2; lakes = true; }
  }
  atmosphere {
    preset = golden_hour;
    clouds { altitude = 72; coverage = 0.4; }
    valley_mist { altitude = 12; density = 0.3; }
  }
  region central {
    landform = basin;
    at = (0, 0);
    radius = 60;
    elevation = 52;
    climate = temperate;
    blend = 12;
  }
  settlement haven {
    at = (-26, 20);
    radius = 12;
    safe_zone = 16;
    flatten { blend = 8; }
    place tavern as inn { offset = (0, 0, 0); facing = south; }
  }
  road high_road {
    from = haven;
    to = (28, -20);
    width = 4;
    max_slope = 0.3;
    surface = cobble;
  }
  landmark watch_spire {
    kind = lighthouse;
    at = (0, -28);
    elevation = 36;
    visibility_from = [(-26, 20)];
  }
  zone frost_hollow {
    bounds = ((-8, -8), (24, 24));
    danger = 2;
    patrol_routes = [(4, 4), (16, 12)];
    encounter {
      cooldown = 30;
      max_active = 4;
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
  manifest: SdkManifestInput,
): Promise<void> => {
  const product = compileTestWorld(parseWorldSource(WORLD_SOURCE, 'skyward.ashfox'));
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
      getLoadedChunks: () => { cx: number; cz: number; lod?: THREE.LOD }[];
      setTimeStage: (stage: string) => { stage: string } | undefined;
      setWeather: (preset: string) => { preset: string } | undefined;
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
      dispose: () => void;
    }>;
    dispose: () => void;
  };

  const mockFiles = new Map<string, Uint8Array | string>([
    ['assets/skyward/skyward_vale.world.json', bundle.manifestJson],
    ['assets/skyward/world_horizon.glb', bundle.horizonGlbBytes],
    ...(bundle.canopyGlbBytes
      ? [['assets/skyward/world_canopy.glb', bundle.canopyGlbBytes] as const]
      : []),
  ]);
  for (const ch of bundle.chunks) {
    mockFiles.set(`assets/skyward/${ch.glbPath}`, ch.glbBytes);
    mockFiles.set(`assets/skyward/${ch.navBinPath}`, ch.navBinBytes);
    mockFiles.set(`assets/skyward/${ch.heightBinPath}`, ch.heightBinBytes);
  }

  const mockFetch = async (url: string): Promise<Response> => {
    const val = mockFiles.get(url);
    if (val === undefined) return new Response(null, { status: 404 });
    if (url.endsWith('c_1_1.nav.bin')) {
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
      assert.ok(mockFiles.has(url), `unexpected glb load: ${url}`);
      const g = new THREE.Group();
      const mkMesh = (suffix: string) => {
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const origDispose = geom.dispose.bind(geom);
        geom.dispose = () => {
          disposedGeoms += 1;
          origDispose();
        };
        const m = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
        m.name = `${path.basename(url, '.glb')}_${suffix}`;
        return m;
      };
      // Chunk GLBs declare LOD distances on the owning node (node 0), not on the scene.
      const owner = new THREE.Group();
      owner.userData = { ashfox: { lod: { distances: [0, 96, 240] } } };
      owner.add(mkMesh('LOD0'), mkMesh('LOD1'));
      g.add(owner);
      return { scene: g, animations: [] };
    },
  };

  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    manifest,
    loader: mockLoader,
    fetchFn: mockFetch,
  });

  const world = await runtime.loadWorld('world.skyward');
  assert.equal(world.id, 'skyward_vale');
  assert.ok(world.canopy, 'expected world_canopy to attach');
  assert.ok(scene.children.includes(world.root));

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
  const expectedCenterZ =
    (sidecarFailChunk.meta.boundsMin[2] + sidecarFailChunk.meta.boundsMax[2]) * 0.5;
  assert.ok(Math.abs(lodWorldPos.x - expectedCenterX) < 1e-3);
  assert.ok(Math.abs(lodWorldPos.z - expectedCenterZ) < 1e-3);
  assert.ok(levelWorldPos.length() < 1e-3, 'LOD level mesh must keep world origin');
  assert.deepEqual(
    sidecarFailChunk.lod.levels.map((lv) => lv.distance),
    [0, 96],
    'chunk LOD must use the distances declared on its owning node',
  );

  assert.equal(
    world.activeTimeStage,
    'golden_hour',
    'runtime starts at the authored atmosphere stage',
  );
  assert.equal(world.setTimeStage('night')?.stage, 'night');
  assert.equal(world.setWeather('snowstorm'), undefined, 'temperate world ships no snowstorm');
  assert.equal(world.setWeather('rain')?.preset, 'rain');
  assert.ok(scene.fog instanceof THREE.FogExp2);
  assert.ok(world.getActiveNightLights().length >= 2);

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
  const firstChunk = world.getLoadedChunks()[0]!;
  assert.equal(world.unloadChunk(firstChunk.cx, firstChunk.cz), true);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(
    disposedGeoms > beforeDispose,
    'unloading streamed chunk must reclaim template GPU resources',
  );
  world.dispose();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(
    disposedGeoms >= beforeDispose + 4,
    'disposing world must reclaim horizon and canopy templates',
  );
  assert.equal(scene.children.includes(world.root), false);
  runtime.dispose();
};

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-world-'));
const manifest: SdkManifestInput = {
  assets: [
    {
      id: 'world.skyward',
      kind: 'world',
      path: 'assets/skyward/skyward_vale.world.json',
      meta: 'assets/skyward/skyward_vale.world.json',
      model: 'assets/skyward/world_horizon.glb',
    },
  ],
};

const sdks = generateAllRuntimeSdks(manifest);
assert.equal(sdks.three.length, 1);
const jsCode = compileStrictThree(generateRuntimeSdk('three', manifest)[0]!.content, temp);

const unitySrc = sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
assert.equal((unitySrc.match(/\{/g) ?? []).length, (unitySrc.match(/\}/g) ?? []).length);
assert.match(unitySrc, /LoadWorldFromJson/);
assert.match(unitySrc, /class AshfoxWorldHandle/);
assert.match(unitySrc, /IsWalkableAt/);
assert.match(unitySrc, /IndexWorldSpawnPoints/);
assert.match(unitySrc, /RollEncounter/);
assert.match(unitySrc, /DisposeWorlds/);

const godotSrc = sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
assert.match(godotSrc, /class AshfoxWorldHandle:/);
assert.match(godotSrc, /func load_world\(/);
assert.match(godotSrc, /func is_walkable_at\(/);
assert.match(godotSrc, /spawnPoints/);
assert.match(godotSrc, /func roll_encounter\(/);

const p = runThreeWorldRuntimeTest(jsCode, manifest).finally(() =>
  fs.rmSync(temp, { recursive: true, force: true }),
);
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(p);
