import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk, type GameSoundVariant } from '../../src';
import type { RuntimeManifestFixture } from '../support/gamewire';
import { WORLD_WIRE_FIXTURE } from './worldwirefix';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
export const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** Assert every string/regex token matches `source` (and none of `forbidden` match). */
export const assertTokens = (
  source: string,
  required: string | readonly (string | RegExp)[],
  forbidden: string | readonly (string | RegExp)[] = [],
  label = '',
): void => {
  const reqList = typeof required === 'string' ? required.split('|') : required;
  const forbList = typeof forbidden === 'string' ? forbidden.split('|') : forbidden;
  for (const token of reqList) {
    if (typeof token === 'string') assert.ok(source.includes(token), `${label} missing ${token}`);
    else assert.match(source, token, label);
  }
  for (const token of forbList) {
    if (typeof token === 'string')
      assert.equal(source.includes(token), false, `${label} forbidden ${token}`);
    else assert.doesNotMatch(source, token, label);
  }
};

/** Minimal valid world wire manifest built on WORLD_WIRE_FIXTURE with explicit overrides. */
export const makeWorldWire = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  ...WORLD_WIRE_FIXTURE,
  id: 'test_world',
  size: 128,
  chunkSize: 64,
  chunksPerAxis: 2,
  horizonFile: 'world_horizon.glb',
  heightBin: {
    ...WORLD_WIRE_FIXTURE.heightBin,
    samplesPerAxis: 2,
    spacing: 32,
  },
  chunks: [{ cx: 0, cz: 0 }],
  ...overrides,
});

/** Install a deterministic requestAnimationFrame, cancelAnimationFrame, and performance.now clock for `fn`. */
export const withFakeRaf = async <T>(
  fn: (
    frames: Map<number, FrameRequestCallback>,
    clock: { readonly now: () => number; readonly advance: (ms: number) => void },
  ) => Promise<T>,
  autoFlush = false,
): Promise<T> => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  let now = 0;
  const raf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const caf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  const perfNow = mock.method(performance, 'now', () => now);
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      if (autoFlush) {
        queueMicrotask(() => {
          const fnCb = frames.get(id);
          if (fnCb) {
            frames.delete(id);
            fnCb(now);
          }
        });
      }
      return id;
    },
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: (id: number) => void frames.delete(id),
  });
  try {
    return await fn(frames, {
      now: () => now,
      advance: (ms) => {
        now += ms;
      },
    });
  } finally {
    perfNow.mock.restore();
    if (raf) Object.defineProperty(globalThis, 'requestAnimationFrame', raf);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    if (caf) Object.defineProperty(globalThis, 'cancelAnimationFrame', caf);
    else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  }
};

const sdkCache = new Map<string, Record<string, unknown>>();

/** Transpile and evaluate the generated Three.js runtime SDK once per (target, assetIds) key. */
export const loadThreeSdk = <T extends Record<string, unknown> = Record<string, unknown>>(
  assetIds: readonly string[] = [],
  target: 'three' | 'three@v185' = 'three',
): T => {
  const key = `${target}\u0000${assetIds.join('\u0000')}`;
  const cached = sdkCache.get(key);
  if (cached) return cached as T;
  const source = generateRuntimeSdk(target, [...assetIds])[0]!.content;
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(mod.exports, repoRequire, mod);
  sdkCache.set(key, mod.exports);
  return mod.exports as T;
};

/** Minimal .ashfoxworkspace JSON builder for directory-workspace tests. */
export const makeDirectoryConfig = (options: {
  readonly name: string;
  readonly packageName?: string;
  readonly root?: string;
  readonly entries: readonly { readonly name: string; readonly path: string }[];
  readonly modules?: readonly { readonly subpath: string; readonly path: string }[];
  readonly buildDir?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: options.name,
    packages: [
      {
        name: options.packageName ?? 'app',
        root: options.root ?? 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: options.entries,
          modules: options.modules ?? [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: options.buildDir ?? 'dist/build' },
    exports: [],
    ...options.extra,
  });

/** Minimal sound variant builder for runtime manifest fixtures. */
export const soundVariant = (
  id: string,
  file: string,
  loop: boolean,
  stream: boolean,
): GameSoundVariant => ({
  id,
  file,
  durationSeconds: loop ? 8 : 0.25,
  sampleRate: 48000,
  channels: 1,
  frames: loop ? 384000 : 12000,
  playback: loop ? { kind: 'loop', startFrame: 0, endFrame: 384000 } : { kind: 'oneshot' },
  stream,
});

/** Baseline biped + armor manifest assets shared by armor, hardening, and async-gen tests. */
export const BASE_ARMOR_ASSETS: RuntimeManifestFixture['assets'] = [
  {
    id: 'biped.guard',
    kind: 'model',
    model: 'models/guard.glb',
    rig: {
      contract: 'BipedRig',
      slots: ['armor_head', 'armor_chest', 'armor_hand_l', 'main_hand', 'off_hand'],
    },
    damageState: { state: 'intact', baseId: 'guard' },
  },
  {
    id: 'guard_damaged',
    kind: 'model',
    model: 'models/guard_damaged.glb',
    rig: { contract: 'BipedRig', slots: ['armor_head', 'armor_chest', 'main_hand'] },
    damageState: { state: 'damaged', baseId: 'guard' },
  },
  {
    id: 'armor.iron_helm',
    kind: 'model',
    model: 'armor/iron_helm.glb',
    armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'iron_plate' },
  },
  {
    id: 'armor.gold_helm',
    kind: 'model',
    model: 'armor/gold_helm.glb',
    armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'gold_plate' },
  },
  {
    id: 'armor.iron_cuirass',
    kind: 'model',
    model: 'armor/iron_cuirass.glb',
    armor: { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5, setId: 'iron_plate' },
  },
  {
    id: 'armor.iron_gauntlet_l',
    kind: 'model',
    model: 'armor/iron_gauntlet_l.glb',
    armor: { rig: 'BipedRig', slot: 'armor_hand_l', clearanceU: 0.4, setId: 'iron_plate' },
  },
];

/** Build a minimal Three.js group with named anchor child nodes (for armor/equip tests). */
export const makeAnchorScene = (
  anchors: readonly (string | readonly [string, number, number, number])[],
  animations: THREE.AnimationClip[] = [],
): { scene: THREE.Group; animations: THREE.AnimationClip[] } => {
  const scene = new THREE.Group();
  for (const item of anchors) {
    const node = new THREE.Object3D();
    if (typeof item === 'string') {
      node.name = item;
    } else {
      node.name = item[0];
      node.position.set(item[1], item[2], item[3]);
    }
    scene.add(node);
  }
  return { scene, animations };
};
