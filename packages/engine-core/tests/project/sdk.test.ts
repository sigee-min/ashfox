import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  ANIM_CULL_DISTANCE,
  DEFAULT_LOD_DISTANCES,
} from '../../../../packages/library/sdk/spec/runtime';
import {
  LATEST_SDK_MAJOR,
  SDK_GENERATORS,
  SDK_TARGETS,
  SUPPORTED_SDK_MAJORS,
  generateAllRuntimeSdks,
  generateRuntimeSdk,
  parseSdkTargetSpec,
  readDirectoryWorkspace,
} from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { registerTest } from '../support/pending';
import { REPO_ROOT, assertTokens, loadThreeSdk, makeDirectoryConfig } from './harness';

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
      damageState: { state: 'intact', baseId: 'sentinel' },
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
    { id: 'armor.visor_probe', kind: 'model', model: 'models/visor_probe.glb' },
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

const ASSET_IDS = SAMPLE_MANIFEST.assets.map((a) => a.id);
const RUNTIME_MANIFEST = gameWireFixture(SAMPLE_MANIFEST.assets);

// 1. SDK target registry, major-version contract, workspace sdk field, and deterministic emission.
{
  assert.deepEqual(SDK_TARGETS, ['three', 'unity', 'godot']);
  assert.deepEqual(Object.keys(SDK_GENERATORS), ['three', 'unity', 'godot']);
  assert.deepEqual(SUPPORTED_SDK_MAJORS, { three: ['v185'], unity: ['v6'], godot: ['v4'] });
  assert.deepEqual(LATEST_SDK_MAJOR, { three: 'v185', unity: 'v6', godot: 'v4' });
  for (const [spec, expected] of [
    ['three', { target: 'three', major: 'v185' }],
    ['three@v185', { target: 'three', major: 'v185' }],
    ['unity@v6', { target: 'unity', major: 'v6' }],
    ['godot@v4', { target: 'godot', major: 'v4' }],
  ] as const) {
    assert.deepEqual(parseSdkTargetSpec(spec), expected);
  }
  for (const bad of ['unity@v5', 'godot@v3', 'three@v150', 'three@', 'unknown@v1']) {
    assert.throws(() => parseSdkTargetSpec(bad), /Unsupported/);
    assert.throws(() => generateRuntimeSdk(bad), /Unsupported/);
  }

  const first = generateAllRuntimeSdks(ASSET_IDS);
  assert.deepEqual(first, generateAllRuntimeSdks(ASSET_IDS));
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
      'AshfoxParticles.shader',
      'AshfoxWorldWater.shader',
      'AshfoxWorldTerrainArray.shader',
      'AshfoxPointDepth.shader',
      'AshfoxWorldFoliageMask.shader',
      'AshfoxWorldLeafBlock.shader',
    ],
  );
  assert.deepEqual(
    first.godot.map((f) => f.fileName),
    ['ashfox_runtime.gd', 'ashfox_actor.gd', 'ashfox_world_water.gdshader'],
  );

  const wsJson = (sdk?: unknown) =>
    makeDirectoryConfig({
      name: 'sdk_ws',
      packageName: 'models',
      root: 'assets/models',
      entries: [{ name: 'box', path: 'box.ashfox' }],
      extra: sdk !== undefined ? { sdk } : undefined,
    });
  assert.equal(readDirectoryWorkspace(wsJson()).sdk, undefined);
  assert.deepEqual(readDirectoryWorkspace(wsJson([])).sdk, []);
  assert.deepEqual(readDirectoryWorkspace(wsJson(['three', 'godot'])).sdk, ['three', 'godot']);
  for (const bad of [['unreal'], ['three', 'three'], 'three']) {
    assert.throws(() => readDirectoryWorkspace(wsJson(bad)));
  }

  // Cross-engine brace balance, GDScript indentation hygiene, and unresolved marker fail-closed gate.
  const cs = first.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  const csActor = first.unity.find((f) => f.fileName === 'AshfoxAssetActor.cs')!.content;
  const gd = first.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  for (const src of [cs, csActor]) {
    assert.equal((src.match(/\{/g) ?? []).length, (src.match(/\}/g) ?? []).length);
  }
  for (const line of gd.split('\n')) assert.doesNotMatch(line, /^\t* +\S/);
  for (const file of [...first.godot, ...first.unity]) {
    assert.doesNotMatch(
      file.content,
      /@ashfox:(?:adapter-|water-|crowd-core|world-batch|world-wire|tuning|shaders|offhand-ik)/,
    );
  }
  assert.match(first.three[0]!.content, /loadWorld\(/);
  assert.match(cs, /LoadWorldFromJson\(/);
  assert.match(gd, /func load_world\(/);
}

// 2. Compile generated ashfox-three.ts with strict TypeScript (`tsc --noEmit`).
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-three-'));
  try {
    const threeSource = generateRuntimeSdk('three', ASSET_IDS)[0]!.content;
    assert.equal(ANIM_CULL_DISTANCE, 80);
    assert.deepEqual([...DEFAULT_LOD_DISTANCES], [0, 18, 45]);
    assert.match(threeSource, /export const ANIM_CULL_DISTANCE = 80;/);
    assert.match(
      threeSource,
      /export const DEFAULT_LOD_DISTANCES: readonly \[number, number, number\] = Object\.freeze\(\[0, 18, 45\]\);/,
    );
    assert.equal(threeSource.match(/\bconst DEFAULT_LOD_DISTANCES\b/g)?.length, 1);

    const threeFile = path.join(temp, 'ashfox-three.ts');
    fs.writeFileSync(threeFile, threeSource, 'utf8');
    const program = ts.createProgram([threeFile], {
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
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    assert.equal(
      diagnostics.length,
      0,
      diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'),
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

interface ThreeSdkModule extends Record<string, unknown> {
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
      getHitZone: (c: unknown) => { id: string; multiplier: number; tag: string } | undefined;
      setDamageState: (state: string) => Promise<void>;
      equip: (
        socket: string,
        assetId: string | null,
      ) => Promise<{ id: string; root: THREE.Object3D } | null>;
      play: (clip: string, opts?: Record<string, unknown>) => THREE.AnimationAction | null;
      stop: () => void;
      die: (clip?: string) => THREE.AnimationAction | null;
      onCue: (
        name: string,
        cb: (cue: { name: string; worldPosition: number[]; data: Record<string, unknown> }) => void,
      ) => () => void;
    }>;
    update: (dt: number, cameraOrPos?: unknown) => void;
    getStats: () => { templates: number };
    dispose: () => void;
  };
  bindWorldRootPom: (root: THREE.Object3D, worldRoot?: THREE.Object3D | null) => void;
}

// 3. Execute generated ashfox-three.ts: actor lifecycle, cues, death clips, POM rebind, and AnimLOD.
const runThreeSdkChecks = async (): Promise<void> => {
  const sdkMod = loadThreeSdk<ThreeSdkModule>(ASSET_IDS);

  // 3a. Sentinel actor spawn, LOD, hitzones, equip, cues, damageState, and missing-anchor rejection.
  {
    const sentinelGroup = new THREE.Group();
    sentinelGroup.name = 'sentinel';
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
    const damagedGroup = new THREE.Group();
    damagedGroup.name = 'sentinel_damaged';
    const damagedBack = new THREE.Object3D();
    damagedBack.name = 'anchor_back_slot';
    damagedGroup.add(damagedBack);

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
    const mockLoader = {
      setMeshoptDecoder: () => mockLoader,
      loadAsync: async (url: string) => {
        if (url.includes('flame_arc'))
          return {
            scene: new THREE.Group(),
            animations: [new THREE.AnimationClip('flame_arc', 0.4, [])],
          };
        if (url.includes('visor_probe')) return { scene: helmGroup, animations: [] };
        if (url.includes('sentinel_damaged')) return { scene: damagedGroup, animations: [clip] };
        return { scene: sentinelGroup, animations: [clip] };
      },
    };
    const cues: { name: string; worldPosition: number[]; data: Record<string, unknown> }[] = [];
    const vfxEvents: { id: string; anchor?: string }[] = [];
    const soundEvents: { id: string; loop: boolean; loopStart: number; loopEnd: number }[] = [];
    const mockFetch = async () => new Response(null, { status: 404 });
    const runtime = sdkMod.createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifest: RUNTIME_MANIFEST,
      loader: mockLoader,
      fetchFn: mockFetch,
      onVfxSpawn: (ev: { id: string; anchor?: string }) => vfxEvents.push(ev),
      onSoundPlay: (ev: { id: string; loop: boolean; loopStart: number; loopEnd: number }) =>
        soundEvents.push(ev),
    });

    const actor = await runtime.spawn('creature.sentinel', {
      world: dryWorld,
      position: [4, 0, -2],
    });
    assert.ok(actor.lod instanceof THREE.LOD && actor.lod.levels.length === 2);
    assert.equal((lod0.material as THREE.MeshBasicMaterial).blending, THREE.AdditiveBlending);
    assert.equal(actor.getAnchor('weapon_tip')?.name, 'anchor_weapon_tip');
    assert.notEqual(actor.getAnchor('weapon_tip'), anchorTip);
    const lod0Clone = actor.root.getObjectByName('sentinel_LOD0') as THREE.Mesh;
    assert.equal(lod0Clone.geometry, lod0.geometry);
    assert.equal(lod0Clone.material, lod0.material);
    assert.equal(actor.getAnchor('back_slot')?.name, 'anchor_back_slot');
    assert.equal(actor.colliders?.profile, 'creature');
    assert.equal(
      actor.getHitZone({ object: actor.root.getObjectByName('hitzone_head')! })?.multiplier,
      2.0,
    );
    assert.equal(actor.getHitZone('headshot')?.id, 'head');

    const helm = await actor.equip('head_helm', 'armor.visor_probe');
    assert.equal(helm?.id, 'armor.visor_probe');
    assert.equal(helm?.root.parent?.parent, actor.root.getObjectByName('head'));
    assert.notEqual(helm?.root.parent?.parent, headBone);
    assert.equal(await actor.equip('head_helm', null), null);

    actor.onCue('melee_hitbox', (c) => cues.push(c));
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
  }

  // 3b. Death clip auto-discovery & bindWorldRootPom single-patch rebind.
  {
    for (const clipName of ['biped_death_front', 'quad_death']) {
      const loader = {
        setMeshoptDecoder: () => loader,
        register: () => loader,
        loadAsync: async () => ({
          scene: new THREE.Group(),
          animations: [new THREE.AnimationClip(clipName, 0.8, [])],
        }),
      };
      const rt = sdkMod.createAshfoxRuntime({
        scene: new THREE.Scene(),
        manifest: gameWireFixture([{ id: 'mob', kind: 'model', model: `${clipName}.glb` }]),
        loader,
      });
      const actor = await rt.spawn('mob', { world: dryWorld });
      assert.equal(actor.die()?.getClip().name, clipName);
      rt.dispose();
    }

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
    sdkMod.bindWorldRootPom(rootA, rootA);
    const arrA = sharedMat.userData.__ashfoxTerrainArr;
    sdkMod.bindWorldRootPom(rootB, rootB);
    const arrB = sharedMat.userData.__ashfoxTerrainArr;
    assert.ok(arrA && arrB && arrA !== arrB);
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
    assert.equal(
      (
        fakeShader.fragmentShader.match(
          /uniform\s+highp\s+sampler2DArray\s+uAshfoxTerrainBaseArr\b/g,
        ) ?? []
      ).length,
      1,
    );
  }

  // 3c. Distance-based animation LOD throttling, posed LOD2 hold, and late-arriving VFX disposal.
  {
    const knightManifest = gameWireFixture([
      { id: 'mob.knight', kind: 'model', model: 'models/knight.glb' },
    ]);
    const makeTemplate = () => {
      const clip = new THREE.AnimationClip('walk', 2.0, []);
      clip.userData = { ashfoxCues: [{ kind: 'event', time: 0.5, name: 'step' }] };
      return { scene: new THREE.Group(), animations: [clip] };
    };
    const loader = { setMeshoptDecoder: () => loader, loadAsync: async () => makeTemplate() };
    const runtime = sdkMod.createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifest: knightManifest,
      loader,
    });
    const tiers = [
      { name: 'lod0', pos: [5, 0, 0], expectedUpdates: 60 },
      { name: 'lod1', pos: [25, 0, 0], expectedUpdates: 30 },
      { name: 'lod2', pos: [55, 0, 0], expectedUpdates: 15 },
      { name: 'culled', pos: [120, 0, 0], expectedUpdates: 0 },
    ] as const;
    const updatesByRoot = new Map<THREE.Object3D, { count: number; totalDt: number }>();
    const origUpdate = THREE.AnimationMixer.prototype.update;
    THREE.AnimationMixer.prototype.update = function (this: THREE.AnimationMixer, dt: number) {
      const rec = updatesByRoot.get(this.getRoot() as THREE.Object3D);
      if (rec) {
        rec.count += 1;
        rec.totalDt += dt;
      }
      return origUpdate.call(this, dt);
    };
    try {
      const cueCounts: number[] = [];
      const actors = await Promise.all(
        tiers.map(async (t) => {
          const actor = await runtime.spawn('mob.knight', { world: dryWorld, position: t.pos });
          updatesByRoot.set(actor.root, { count: 0, totalDt: 0 });
          actor.play('walk', { loop: false });
          const idx = cueCounts.length;
          cueCounts.push(0);
          actor.onCue('step', () => (cueCounts[idx]! += 1));
          return actor;
        }),
      );
      const camera = new THREE.PerspectiveCamera();
      const dt = 1 / 60;
      for (let f = 0; f < 60; f += 1) runtime.update(dt, camera);
      for (let i = 0; i < tiers.length; i += 1) {
        const tier = tiers[i]!;
        const rec = updatesByRoot.get(actors[i]!.root)!;
        assert.equal(rec.count, tier.expectedUpdates, tier.name);
        if (tier.expectedUpdates > 0) {
          const expectedDt =
            (tier.expectedUpdates === 60 ? 60 : tier.expectedUpdates === 30 ? 59 : 57) * dt;
          assert.ok(Math.abs(rec.totalDt - expectedDt) < 1e-6);
        }
        assert.equal(cueCounts[i], 1);
      }
      const before = updatesByRoot.get(actors[3]!.root)!.count;
      runtime.update(dt);
      assert.equal(updatesByRoot.get(actors[3]!.root)!.count, before + 1);
    } finally {
      THREE.AnimationMixer.prototype.update = origUpdate;
      runtime.dispose();
    }

    // Posed LOD2 hold on clamped one-shot death clip.
    const skinnedTier = (name: string, tierIdx: 0 | 1) => {
      const tier = new THREE.Group();
      tier.name = name;
      tier.userData.ashfoxTier = tierIdx;
      const mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
      mesh.bind(new THREE.Skeleton([]));
      tier.add(mesh);
      return tier;
    };
    const poseLoader = {
      setMeshoptDecoder: () => poseLoader,
      loadAsync: async () => {
        const scene = new THREE.Group();
        const proxy = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
        proxy.name = 'knight_LOD2';
        proxy.userData.ashfoxTier = 2;
        scene.add(skinnedTier('knight_LOD0', 0), skinnedTier('knight_LOD1', 1), proxy);
        return {
          scene,
          animations: [
            new THREE.AnimationClip('walk', 1, []),
            new THREE.AnimationClip('die', 1, []),
          ],
        };
      },
    };
    const poseRt = sdkMod.createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifest: knightManifest,
      loader: poseLoader,
    });
    try {
      const actor = await poseRt.spawn('mob.knight', { world: dryWorld });
      const levels = actor.lod?.levels ?? [];
      assert.equal(levels.length, 3);
      assert.equal(levels[2]!.distance, 45);
      actor.play('die', { loop: false });
      assert.equal(levels[2]!.distance, Infinity);
      assert.equal(levels[1]!.distance, 18);
      actor.play('walk', { loop: true });
      assert.equal(levels[2]!.distance, 45);
      actor.play('die', { loop: false });
      actor.stop();
      assert.equal(levels[2]!.distance, 45);
    } finally {
      poseRt.dispose();
    }

    // Late-arriving VFX template disposed cleanly after runtime.dispose().
    let resolveVfx!: (v: unknown) => void;
    let disposedGeo = 0;
    let disposedMat = 0;
    const vfxGroup = new THREE.Group();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshBasicMaterial();
    geo.addEventListener('dispose', () => (disposedGeo += 1));
    mat.addEventListener('dispose', () => (disposedMat += 1));
    vfxGroup.add(new THREE.Mesh(geo, mat));
    const cueClip = new THREE.AnimationClip('cue', 1, []);
    cueClip.userData = { ashfoxCues: [{ kind: 'vfx', time: 0.05, name: 'vfx.late' }] };
    const lateRt = sdkMod.createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifest: gameWireFixture([
        { id: 'mob.late', kind: 'model', model: 'm.glb' },
        { id: 'vfx.late', kind: 'vfx', model: 'v.glb', loop: 'once', durationSeconds: 0.5 },
      ]),
      loader: {
        loadAsync: (url: string) =>
          url.includes('v.glb')
            ? new Promise((r) => (resolveVfx = r))
            : Promise.resolve({ scene: new THREE.Group(), animations: [cueClip] }),
      },
    });
    const lateActor = await lateRt.spawn('mob.late', { world: dryWorld });
    lateActor.play('cue');
    lateRt.update(0.1);
    await new Promise((r) => setTimeout(r, 0));
    lateRt.dispose();
    resolveVfx({ scene: vfxGroup, animations: [] });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(disposedGeo, 1);
    assert.equal(disposedMat, 1);
    assert.equal(lateRt.getStats().templates, 0);
  }
  console.log('sdk: generation, strict tsc, major/batch parity, runtime execution & AnimLOD ok');
};

registerTest(runThreeSdkChecks());
