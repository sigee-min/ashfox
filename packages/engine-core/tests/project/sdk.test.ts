import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  SDK_GENERATORS,
  SDK_TARGETS,
  generateAllRuntimeSdks,
  generateRuntimeSdk,
  readDirectoryWorkspace,
} from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const SAMPLE_MANIFEST: RuntimeManifestFixture = {
  name: 'demo',
  assets: [
    {
      id: 'creature.sentinel',
      kind: 'model',
      model: 'models/sentinel.glb',
      clips: [{ name: 'spark_probe', durationSeconds: 1.0 }],
      colliders: {
        profile: 'creature',
        aabb: { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] },
        colliders: [
          { shape: 'capsule', axis: 'y', center: [0, 0.9, 0], radius: 0.45, height: 1.8 },
        ],
        hitzones: [
          {
            id: 'head',
            bone: 'head',
            shape: 'box',
            multiplier: 2.0,
            tag: 'headshot',
            center: [0, 1.6, 0],
            localCenter: [0, 0.1, 0],
            size: [0.4, 0.4, 0.4],
          },
        ],
      },
      damageState: {
        state: 'intact',
        baseId: 'sentinel',
      },
    },
    {
      id: 'creature.sentinel_damaged',
      kind: 'model',
      model: 'models/sentinel_damaged.glb',
      damageState: {
        state: 'damaged',
        baseId: 'sentinel',
        breakVfx: 'vfx.flame_arc',
        breakSound: 'sfx.ambient_probe',
      },
    },
    {
      id: 'armor.visor_probe',
      kind: 'model',
      model: 'models/visor_probe.glb',
    },
    {
      id: 'vfx.flame_arc',
      kind: 'vfx',
      model: 'vfx/flame_arc.glb',
      vfxSpec: 'vfx/flame_arc.vfx.json',
      loop: 'once',
      durationSeconds: 0.4,
    },
    {
      id: 'sfx.ambient_probe',
      kind: 'sound',
      codec: 'ogg',
      variants: [
        {
          id: 'base',
          file: 'audio/ambient_probe.ogg',
          durationSeconds: 1.0,
          sampleRate: 48000,
          channels: 2,
          frames: 48000,
          playback: { kind: 'loop', startFrame: 0, endFrame: 48000 },
          stream: true,
        },
      ],
    },
  ],
};

const RUNTIME_MANIFEST = gameWireFixture(SAMPLE_MANIFEST.assets);

// 1. Strategy map, deterministic generation, and manifest IDs.
{
  assert.deepEqual(SDK_TARGETS, ['three', 'unity', 'godot']);
  assert.deepEqual(Object.keys(SDK_GENERATORS), ['three', 'unity', 'godot']);
  const first = generateAllRuntimeSdks(SAMPLE_MANIFEST.assets.map((asset) => asset.id));
  const second = generateAllRuntimeSdks(SAMPLE_MANIFEST.assets.map((asset) => asset.id));
  assert.deepEqual(first, second);
  assert.equal(first.three[0]?.fileName, 'ashfox-three.ts');
  assert.match(
    first.three[0]!.content,
    /ASHFOX_GENERATED_ASSET_IDS = \["creature\.sentinel","creature\.sentinel_damaged","armor\.visor_probe","vfx\.flame_arc","sfx\.ambient_probe"\]/,
  );
  assert.deepEqual(
    first.unity.map((f) => f.fileName),
    [
      'AshfoxRuntime.cs',
      'AshfoxAssetActor.cs',
      'AshfoxVolumeFeature.cs',
      'AshfoxParticles.shader',
      'AshfoxVolume.shader',
      'AshfoxWorldWater.shader',
      'AshfoxWorldSky.shader',
      'AshfoxWorldTerrainArray.shader',
      'AshfoxPointDepth.shader',
      'AshfoxWorldFoliageMask.shader',
      'AshfoxWorldLeafBlock.shader',
      'AshfoxWorldGrade.shader',
    ],
  );
  assert.deepEqual(
    first.godot.map((f) => f.fileName),
    [
      'ashfox_runtime.gd',
      'ashfox_actor.gd',
      'ashfox_world_water.gdshader',
      'ashfox_world_sky.gdshader',
    ],
  );
}

// 2. Closed `.ashfoxworkspace` sdk field validation.
{
  const baseCfg = {
    format: 'ashfox-workspace',
    version: 1,
    name: 'sdk_ws',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'box', path: 'box.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  };
  assert.equal(readDirectoryWorkspace(JSON.stringify(baseCfg)).sdk, undefined);
  assert.deepEqual(readDirectoryWorkspace(JSON.stringify({ ...baseCfg, sdk: [] })).sdk, []);
  assert.deepEqual(
    readDirectoryWorkspace(JSON.stringify({ ...baseCfg, sdk: ['three', 'godot'] })).sdk,
    ['three', 'godot'],
  );
  assert.throws(() => readDirectoryWorkspace(JSON.stringify({ ...baseCfg, sdk: ['unreal'] })));
  assert.throws(() =>
    readDirectoryWorkspace(JSON.stringify({ ...baseCfg, sdk: ['three', 'three'] })),
  );
  assert.throws(() => readDirectoryWorkspace(JSON.stringify({ ...baseCfg, sdk: 'three' })));
  const worldSdks = generateAllRuntimeSdks(['world.demo']);
  assert.match(worldSdks.three[0]!.content, /loadWorld\(/);
  assert.match(worldSdks.unity[0]!.content, /LoadWorldFromJson\(/);
  assert.match(worldSdks.godot[0]!.content, /func load_world\(/);
}

// 3. Compile generated ashfox-three.ts with strict TypeScript (`tsc --noEmit`).
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-three-'));
const threeSource = generateRuntimeSdk(
  'three',
  SAMPLE_MANIFEST.assets.map((asset) => asset.id),
)[0]!.content;
const threeFile = path.join(temp, 'ashfox-three.ts');
fs.writeFileSync(threeFile, threeSource, 'utf8');

const compileGeneratedThree = (): void => {
  const compilerOptions: ts.CompilerOptions = {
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
  const program = ts.createProgram([threeFile], compilerOptions);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(
    diagnostics.length,
    0,
    diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'),
  );
};

// 4. Execute generated ashfox-three.ts against a mock Three.js scene!
const runThreeRuntimeExecutionTest = async (): Promise<void> => {
  const transpiled = ts.transpileModule(threeSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  });
  const jsFile = path.join(temp, 'ashfox-three.cjs');
  fs.writeFileSync(jsFile, transpiled.outputText, 'utf8');
  const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function(
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    transpiled.outputText,
  );
  fn(mod.exports, repoRequire, mod, jsFile, temp);
  const sdkMod = mod.exports as {
    createAshfoxRuntime: (opts: Record<string, unknown>) => {
      spawn: (
        id: string,
        opts?: Record<string, unknown>,
      ) => Promise<{
        id: string;
        root: THREE.Object3D;
        lod?: THREE.LOD;
        colliders?: { profile: string };
        damageState: string;
        getAnchor: (name: string) => THREE.Object3D | undefined;
        getHitZone: (
          collider: unknown,
        ) => { id: string; multiplier: number; tag: string } | undefined;
        setDamageState: (state: string) => Promise<void>;
        equip: (
          socket: string,
          assetId: string | null,
        ) => Promise<{ id: string; root: THREE.Object3D } | null>;
        play: (clip: string) => THREE.AnimationAction | null;
        onCue: (
          name: string,
          cb: (cue: {
            name: string;
            worldPosition: number[];
            data: Record<string, unknown>;
          }) => void,
        ) => () => void;
      }>;
      update: (dt: number) => void;
      dispose: () => void;
    };
  };

  const sentinelGroup = new THREE.Group();
  sentinelGroup.name = 'sentinel';
  sentinelGroup.userData = { ashfoxLod: { distances: [0, 12, 30] } };
  const lod0 = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({
      userData: { ashfoxBlendMode: 'additive', KHR_materials_unlit: {} },
    }),
  );
  lod0.name = 'sentinel_LOD0';
  lod0.userData.ashfoxTier = 0;
  const lod1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
  lod1.name = 'sentinel_LOD1';
  lod1.userData.ashfoxTier = 1;
  const anchorTip = new THREE.Object3D();
  anchorTip.name = 'anchor_weapon_tip';
  anchorTip.position.set(1, 2, 3);
  const headBone = new THREE.Object3D();
  headBone.name = 'head';
  headBone.position.set(0, 1.5, 0);
  const headHitNode = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshStandardMaterial(),
  );
  headHitNode.name = 'hitzone_head';
  const headHelm = new THREE.Object3D();
  headHelm.name = 'anchor_head_helm';
  headBone.add(headHitNode, headHelm);
  const backSlot = new THREE.Object3D();
  backSlot.name = 'anchor_back_slot';
  sentinelGroup.add(lod0, lod1, anchorTip, headBone, backSlot);

  const helmGroup = new THREE.Group();
  helmGroup.name = 'visor_probe';
  const damagedSentinelGroup = new THREE.Group();
  damagedSentinelGroup.name = 'sentinel_damaged';
  const damagedBackSlot = new THREE.Object3D();
  damagedBackSlot.name = 'anchor_back_slot';
  damagedSentinelGroup.add(damagedBackSlot);

  const clip = new THREE.AnimationClip('spark_probe', 1.0, []);
  clip.userData = {
    ashfoxLoop: 'once',
    ashfoxCues: [
      {
        kind: 'event',
        time: 0.1,
        name: 'melee_hitbox',
        anchor: 'weapon_tip',
        payload: { damage: 45 },
      },
      { kind: 'vfx', time: 0.2, name: 'vfx.flame_arc', anchor: 'weapon_tip' },
      { kind: 'sound', time: 0.3, name: 'sfx.ambient_probe', anchor: 'weapon_tip' },
    ],
  };

  const vfxGroup = new THREE.Group();
  const vfxClip = new THREE.AnimationClip('flame_arc', 0.4, []);

  const mockLoader = {
    setMeshoptDecoder: () => mockLoader,
    loadAsync: async (url: string) => {
      if (url.includes('flame_arc')) return { scene: vfxGroup, animations: [vfxClip] };
      if (url.includes('visor_probe')) return { scene: helmGroup, animations: [] };
      if (url.includes('sentinel_damaged'))
        return { scene: damagedSentinelGroup, animations: [clip] };
      return { scene: sentinelGroup, animations: [clip] };
    },
  };

  const cues: Array<{ name: string; worldPosition: number[]; data: Record<string, unknown> }> = [];
  const vfxEvents: Array<{ id: string; anchor?: string }> = [];
  const soundEvents: Array<{ id: string; loop: boolean; loopStart: number; loopEnd: number }> = [];

  const hooksAnchors = [
    {
      id: 'back_slot',
      schema: 'std.slot',
      position: [16, 32, 0],
      normal: [0, 1, 0],
      rotation: [0, 0, 0],
      props: {},
    },
  ];
  // Hooks ride on the model's glTF extras (`userData.ashfox.hooks`), never on the manifest wire.
  sentinelGroup.userData = {
    ashfox: {
      hooks: {
        schemaVersion: 1,
        assetId: 'sentinel',
        anchors: hooksAnchors,
        colliders: SAMPLE_MANIFEST.assets[0]!.colliders,
      },
    },
  };
  const mockFetch = async () => new Response(null, { status: 404 });

  const scene = new THREE.Scene();
  const runtime = sdkMod.createAshfoxRuntime({
    scene,
    manifest: RUNTIME_MANIFEST,
    loader: mockLoader,
    fetchFn: mockFetch,
    onVfxSpawn: (ev: { id: string; anchor?: string }) => vfxEvents.push(ev),
    onSoundPlay: (ev: { id: string; loop: boolean; loopStart: number; loopEnd: number }) =>
      soundEvents.push(ev),
  });

  const actor = await runtime.spawn('creature.sentinel', { world: dryWorld, position: [4, 0, -2] });
  assert.ok(actor.lod instanceof THREE.LOD);
  assert.equal(actor.lod.levels.length, 2);
  assert.equal((lod0.material as THREE.MeshBasicMaterial).blending, THREE.AdditiveBlending);
  const tipClone = actor.getAnchor('weapon_tip');
  assert.equal(tipClone?.name, 'anchor_weapon_tip');
  assert.notEqual(tipClone, anchorTip, 'actors own a cloned graph, never the cached template');
  const lod0Clone = actor.root.getObjectByName('sentinel_LOD0') as THREE.Mesh;
  assert.equal(lod0Clone.geometry, lod0.geometry, 'clones share template geometry');
  assert.equal(lod0Clone.material, lod0.material, 'clones share template materials');
  assert.equal(actor.getAnchor('back_slot')?.name, 'anchor_back_slot');
  assert.equal(actor.colliders?.profile, 'creature');
  const headHitClone = actor.root.getObjectByName('hitzone_head')!;
  assert.equal(actor.getHitZone({ object: headHitClone })?.multiplier, 2.0);
  assert.equal(actor.getHitZone('headshot')?.id, 'head');

  const equippedHelm = await actor.equip('head_helm', 'armor.visor_probe');
  assert.equal(equippedHelm?.id, 'armor.visor_probe');
  assert.equal(equippedHelm?.root.parent?.parent, actor.root.getObjectByName('head'));
  assert.notEqual(equippedHelm?.root.parent?.parent, headBone);
  assert.equal(await actor.equip('head_helm', null), null);

  actor.onCue('melee_hitbox', (cue) => cues.push(cue));
  assert.ok(actor.play('spark_probe'));

  runtime.update(0.15);
  assert.equal(cues.length, 1);
  assert.deepEqual(cues[0]!.worldPosition, [5, 2, 1]);
  assert.equal(cues[0]!.data.damage, 45);

  runtime.update(0.1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(vfxEvents.length, 1);
  assert.equal(vfxEvents[0]!.id, 'vfx.flame_arc');
  assert.equal(vfxEvents[0]!.anchor, 'anchor_weapon_tip');

  runtime.update(0.1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(soundEvents.length, 1);
  assert.equal(soundEvents[0]!.loop, true);
  assert.equal(soundEvents[0]!.loopStart, 0);
  assert.equal(soundEvents[0]!.loopEnd, 1.0);

  await actor.setDamageState('damaged');
  assert.equal(actor.damageState, 'damaged');

  runtime.dispose();

  // A hooks.json anchor without its GLB anchor_ node fails the spawn, never synthesized.
  hooksAnchors.push({ ...hooksAnchors[0]!, id: 'missing_slot' });
  const strict = sdkMod.createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: RUNTIME_MANIFEST,
    loader: mockLoader,
    fetchFn: mockFetch,
  });
  await assert.rejects(
    strict.spawn('creature.sentinel', { world: dryWorld, position: [4, 0, -2] }),
    /has no GLB node "anchor_missing_slot"/,
  );
  strict.dispose();
};

// 5. Unity C# & Godot 4 GDScript syntax sanity.
{
  const unity = generateRuntimeSdk(
    'unity',
    SAMPLE_MANIFEST.assets.map((asset) => asset.id),
  );
  const csRuntime = unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csActor = unity.find((f) => f.fileName === 'AshfoxAssetActor.cs')!.content;
  for (const src of [csRuntime, csActor]) {
    const opens = (src.match(/\{/g) ?? []).length;
    const closes = (src.match(/\}/g) ?? []).length;
    assert.equal(opens, closes);
  }
  assert.match(csActor, /CapsuleCollider/);
  assert.match(csActor, /DispatchCue/);
  assert.match(csActor, /GetHitZone/);
  assert.match(csActor, /SetDamageState/);
  assert.match(csActor, /Equip\(/);

  const godot = generateRuntimeSdk(
    'godot',
    SAMPLE_MANIFEST.assets.map((asset) => asset.id),
  );
  const gdRuntime = godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  const gdActor = godot.find((f) => f.fileName === 'ashfox_actor.gd')!.content;
  assert.match(gdRuntime, /class_name AshfoxRuntime/);
  assert.match(gdRuntime, /LOOPSTART/);
  assert.match(gdRuntime, /LOOPLENGTH/);
  assert.match(gdActor, /signal cue_triggered/);
  assert.match(gdActor, /CollisionShape3D/);
  assert.match(gdActor, /func get_hit_zone/);
  assert.match(gdActor, /func set_damage_state/);
  assert.match(gdActor, /func equip/);
  const scanSection = gdActor.slice(gdActor.indexOf('func _scan_anchor_nodes'));
  const scanBody = scanSection.slice(0, scanSection.indexOf('\nfunc '));
  assert.doesNotMatch(scanBody, /add_child|_marker/);
  assert.match(scanBody, /anchors\[node\.name\.substr\(7\)\] = node/);
}

compileGeneratedThree();
const p = runThreeRuntimeExecutionTest().finally(() =>
  fs.rmSync(temp, { recursive: true, force: true }),
);
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(p);
