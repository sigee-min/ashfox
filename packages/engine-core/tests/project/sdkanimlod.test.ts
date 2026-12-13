import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  ANIM_CULL_DISTANCE,
  DEFAULT_LOD_DISTANCES,
} from '../../../../packages/library/sdk/spec/runtime';
import { generateRuntimeSdk } from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

// Regression checks for distance-based animation LOD throttling in the web runtime SDK.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const MANIFEST: RuntimeManifestFixture = {
  assets: [{ id: 'mob.knight', kind: 'model', model: 'models/knight.glb' }],
};

const runAnimLodChecks = async (): Promise<void> => {
  assert.equal(ANIM_CULL_DISTANCE, 80);
  assert.deepEqual([...DEFAULT_LOD_DISTANCES], [0, 18, 45]);
  const source = generateRuntimeSdk(
    'three',
    MANIFEST.assets.map((asset) => asset.id),
  )[0]!.content;
  assert.match(source, /export const ANIM_CULL_DISTANCE = 80;/);
  assert.match(
    source,
    /export const DEFAULT_LOD_DISTANCES: readonly \[number, number, number\] = Object\.freeze\(\[0, 18, 45\]\);/,
  );
  assert.equal(
    source.match(/\bconst DEFAULT_LOD_DISTANCES\b/g)?.length,
    1,
    'three keeps one canonical DEFAULT_LOD_DISTANCES',
  );

  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(
    mod.exports,
    createRequire(path.join(REPO_ROOT, 'package.json')),
    mod,
  );
  const { createAshfoxRuntime } = mod.exports as {
    createAshfoxRuntime: (opts: Record<string, unknown>) => {
      spawn(
        id: string,
        opts?: Record<string, unknown>,
      ): Promise<{
        root: THREE.Object3D;
        lod?: THREE.LOD;
        stop(): void;
        play(clip: string, opts?: Record<string, unknown>): THREE.AnimationAction | null;
        onCue(name: string, cb: (ev: { time: number }) => void): () => void;
      }>;
      update(dt: number, cameraOrPos?: unknown): void;
      getStats(): { templates: number };
      dispose(): void;
    };
  };

  const makeTemplate = () => {
    const scene = new THREE.Group();
    const clip = new THREE.AnimationClip('walk', 2.0, []);
    clip.userData = { ashfoxCues: [{ kind: 'event', time: 0.5, name: 'step' }] };
    return { scene, animations: [clip] };
  };

  const loader = { setMeshoptDecoder: () => loader, loadAsync: async () => makeTemplate() };
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    manifest: gameWireFixture(MANIFEST.assets),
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
    const root = this.getRoot() as THREE.Object3D;
    const rec = updatesByRoot.get(root);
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
        actor.onCue('step', () => {
          cueCounts[idx]! += 1;
        });
        return actor;
      }),
    );

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 0, 0);
    const dt = 1 / 60;
    for (let f = 0; f < 60; f += 1) {
      runtime.update(dt, camera);
    }

    for (let i = 0; i < tiers.length; i += 1) {
      const tier = tiers[i]!;
      const rec = updatesByRoot.get(actors[i]!.root)!;
      assert.equal(
        rec.count,
        tier.expectedUpdates,
        `${tier.name}: expected ${tier.expectedUpdates} mixer updates in 60 frames`,
      );
      if (tier.expectedUpdates > 0) {
        const expectedDt =
          tier.expectedUpdates === 60 ? 60 * dt : (60 - tier.expectedUpdates === 30 ? 59 : 57) * dt;
        assert.ok(
          Math.abs(rec.totalDt - expectedDt) < 1e-6,
          `${tier.name}: accumulated dt mismatch (${rec.totalDt} vs ${expectedDt})`,
        );
      }
      assert.equal(cueCounts[i], 1, `${tier.name}: cue must still fire on true dt`);
    }

    // Without camera argument, all actors tick at full rate.
    const baselineBefore = updatesByRoot.get(actors[3]!.root)!.count;
    runtime.update(dt);
    assert.equal(updatesByRoot.get(actors[3]!.root)!.count, baselineBefore + 1);
  } finally {
    THREE.AnimationMixer.prototype.update = origUpdate;
    runtime.dispose();
  }
  await verifyLateTemplateDisposal(createAshfoxRuntime);
  await verifyPosedLodHold(createAshfoxRuntime);
};

// A clamped one-shot pose (death) must never switch to the unskinned LOD2 proxy, which can only
// show the bind pose; looping clips and stop() restore the authored LOD2 distance.
const verifyPosedLodHold = async (
  createAshfoxRuntime: (opts: Record<string, unknown>) => {
    spawn(
      id: string,
      opts: { world: typeof dryWorld },
    ): Promise<{
      lod?: THREE.LOD;
      play(clip: string, opts?: Record<string, unknown>): unknown;
      stop(): void;
    }>;
    dispose(): void;
  },
): Promise<void> => {
  const skinnedTier = (name: string, tierIdx: 0 | 1) => {
    const tier = new THREE.Group();
    tier.name = name;
    tier.userData.ashfoxTier = tierIdx;
    const mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.bind(new THREE.Skeleton([]));
    tier.add(mesh);
    return tier;
  };
  const makeTemplate = () => {
    const scene = new THREE.Group();
    const proxy = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    proxy.name = 'knight_LOD2';
    proxy.userData.ashfoxTier = 2;
    scene.add(skinnedTier('knight_LOD0', 0), skinnedTier('knight_LOD1', 1), proxy);
    const clips = [new THREE.AnimationClip('walk', 1, []), new THREE.AnimationClip('die', 1, [])];
    return { scene, animations: clips };
  };
  const loader = { setMeshoptDecoder: () => loader, loadAsync: async () => makeTemplate() };
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: gameWireFixture(MANIFEST.assets),
    loader,
  });
  try {
    const actor = await runtime.spawn('mob.knight', { world: dryWorld });
    const levels = actor.lod?.levels ?? [];
    assert.equal(levels.length, 3, 'actor groups LOD0..LOD2');
    const lod2 = () => levels[2]!.distance;
    assert.equal(lod2(), 45);
    actor.play('die', { loop: false });
    assert.equal(lod2(), Infinity, 'clamped one-shot pose must not reach the LOD2 proxy');
    assert.equal(levels[1]!.distance, 18, 'skinned LOD1 stays reachable');
    actor.play('walk', { loop: true });
    assert.equal(lod2(), 45, 'looping clip restores LOD2');
    actor.play('die', { loop: false });
    actor.stop();
    assert.equal(lod2(), 45, 'stop() restores LOD2');
  } finally {
    runtime.dispose();
  }
};

const verifyLateTemplateDisposal = async (
  createAshfoxRuntime: (opts: Record<string, unknown>) => {
    spawn(id: string, opts: { world: typeof dryWorld }): Promise<{ play(clip: string): unknown }>;
    update(dt: number): void;
    getStats(): { templates: number };
    dispose(): void;
  },
): Promise<void> => {
  let resolveVfx!: (value: unknown) => void;
  let disposedGeo = 0;
  let disposedMat = 0;
  const vfxGroup = new THREE.Group();
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshBasicMaterial();
  geo.addEventListener('dispose', () => {
    disposedGeo += 1;
  });
  mat.addEventListener('dispose', () => {
    disposedMat += 1;
  });
  vfxGroup.add(new THREE.Mesh(geo, mat));

  const mobGroup = new THREE.Group();
  const clip = new THREE.AnimationClip('cue', 1, []);
  clip.userData = { ashfoxCues: [{ kind: 'vfx', time: 0.05, name: 'vfx.late' }] };
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: gameWireFixture([
      { id: 'mob.late', kind: 'model', model: 'm.glb' },
      { id: 'vfx.late', kind: 'vfx', model: 'v.glb', loop: 'once', durationSeconds: 0.5 },
    ]),
    loader: {
      loadAsync: (url: string) =>
        url.includes('v.glb')
          ? new Promise((r) => {
              resolveVfx = r;
            })
          : Promise.resolve({ scene: mobGroup, animations: [clip] }),
    },
  });
  const actor = await runtime.spawn('mob.late', { world: dryWorld });
  actor.play('cue');
  runtime.update(0.1);
  await new Promise((r) => setTimeout(r, 0));
  runtime.dispose();
  resolveVfx({ scene: vfxGroup, animations: [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(disposedGeo, 1, 'late-arriving VFX geometry must be disposed');
  assert.equal(disposedMat, 1, 'late-arriving VFX material must be disposed');
  assert.equal(runtime.getStats().templates, 0);
};

const pending = runAnimLodChecks();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
