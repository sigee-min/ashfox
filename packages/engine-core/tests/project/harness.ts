import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';
import ts from 'typescript';
import * as THREE from 'three';
import {
  compileDirectoryWorkspace,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  generateRuntimeSdk,
  openAssetProject,
  rasterizeTexture,
  type AssetProject,
  type GameSoundVariant,
} from '../../src';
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

/** Fresh strict TypeScript compiler options for checking generated Three.js SDK files. */
export const strictThreeCompilerOptions = (
  overrides: ts.CompilerOptions = {},
): ts.CompilerOptions => {
  const { paths, ...rest } = overrides;
  return {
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
    ...rest,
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
      ...paths,
    },
  };
};

/** Transpile TypeScript source to CommonJS ES2022 without typechecking. */
export const transpileThreeModule = (source: string): string =>
  ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;

type CompiledModelProduct = Extract<
  Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>['products'][number],
  { kind: 'model' }
>;

/** Open a compiled model product and export it to a GLB with rasterized PNG texture blobs. */
export const exportModelProductToGlb = async (
  prod: CompiledModelProduct,
  options: {
    readonly modelPath?: string;
    readonly exportOptions?: {
      readonly hooks?: CompiledModelProduct['hooks'];
      readonly rigContract?: NonNullable<CompiledModelProduct['telemetry']>['rigContract'];
      readonly rigSockets?: NonNullable<CompiledModelProduct['telemetry']>['rigSockets'];
    };
  } = {},
): Promise<{ readonly bytes: Uint8Array; readonly project: AssetProject }> => {
  const modelPath = options.modelPath ?? 'main';
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: modelPath, revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) throw new Error('open failed');
  const doc = opened.project.document;
  const textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
  const bundle = await exportProductionProjectResolved(
    opened.project,
    { target: 'glb', modelPath },
    {
      ...options.exportOptions,
      resolveBlob: async (ref) => {
        const tex = textures.get(ref.key);
        return tex
          ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, tex)), contentType: 'image/png' }
          : null;
      },
    },
  );
  const glb = bundle.files.find((f) => f.kind === 'binary' && f.path.endsWith('.glb'));
  assert.ok(glb && glb.kind === 'binary');
  return { bytes: glb.data, project: opened.project };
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
  const js = transpileThreeModule(source);
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(mod.exports, repoRequire, mod);
  sdkCache.set(key, mod.exports);
  return mod.exports as T;
};

/** Minimal ashfox-package object for directory-workspace tests. */
export const makePackage = (
  name: string,
  root: string,
  entries: readonly { readonly name: string; readonly path: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[] = [],
  dependencies: readonly { readonly name: string }[] = [],
) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package' as const,
    version: 1 as const,
    dependencies,
    entries,
    modules,
  },
});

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
      makePackage(
        options.packageName ?? 'app',
        options.root ?? 'assets',
        options.entries,
        options.modules,
      ),
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: options.buildDir ?? 'dist/build' },
    exports: [],
    ...options.extra,
  });

/** Default no-op dependency bag for createWorldStreamer unit tests. */
export const makeTestStreamerDeps = <T extends Record<string, unknown>>(overrides: T) => ({
  worldBaseUrl: 'world/',
  fetchFn: undefined,
  waterMeshes: new Set<THREE.Mesh>(),
  floraTimeUniform: { value: 0 },
  floraClones: new Map(),
  streamSidecars: false,
  getRenderer: () => undefined,
  getAtmosphere: () => undefined,
  adoptExportedConfig: () => {},
  onCommitBatch: () => {},
  bindWindowMaterials: () => {},
  ...overrides,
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
