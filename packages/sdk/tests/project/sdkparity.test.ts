import './ambientpacking';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import prettier from 'prettier';
import * as THREE from 'three';
import ts from 'typescript';
import { generateRuntimeSdk } from '../../../engine-core/src';
import {
  discoverLookPhase2Inventory,
  renderThreeProducerRegistry,
} from '../../../engine-core/src/sdk/temporalCamera/discovery';
import { STOCK_QUALITY, type LookQualityTier } from '../../../library/sdk/spec/look';
import type { ThreeGltf } from '../../../library/sdk/three/core/adapter';
import { createTemplateCache } from '../../../library/sdk/three/core/assets';
import * as post from '../../../library/sdk/spec/post';
import { validateTextures } from '../../../engine-core/src/validation/document/textures';
import {
  floraCoverage,
  patchThreeTerrainArrayShaderSource,
} from '../../../library/sdk/three/adapters/v185';
import type {
  Phase2VoxelGiBrick,
  Phase2VoxelGiChunkInput,
  Phase2VoxelGiProducer,
} from '../../../library/sdk/three/core/temporalCamera/frame/contracts';
import { GiResidencyStore } from '../../../library/sdk/three/core/temporalCamera/frame/giResidency';
import {
  bundleBrowserModule,
  emitGlslCore,
  getSharedChrome,
  gf,
  probeSwitch,
  resolveSimulationModule,
  runBrowserModule,
  runWebgl2Probes,
} from '../../../engine-core/tests/support/chromeHarness';
import { checkLayerDecoder } from '../../../engine-core/tests/support/layerdecoder';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
import { readEmbeddedSource } from '../../../engine-core/src/sdk/library';
import { readRepo } from '../../../engine-core/tests/project/harness';
import vectors from '../../../library/sdk/spec/regionalVectors.json';

import { testSurfaceCatalog } from '../../../engine-core/tests/support/look';
const { loadSpecContract } = require('../../../../scripts/quality/sdkParityBindings') as {
  readonly loadSpecContract: () => Record<
    string,
    { values: Record<string, number>; engines: { three: Record<string, string> } }
  >;
};
// 1. Terrain POM shader contract & texture validation.
const { fragmentShader: threePom } = patchThreeTerrainArrayShaderSource(
  THREE.ShaderLib.standard.vertexShader,
  THREE.ShaderLib.standard.fragmentShader,
  undefined,
  undefined,
  [testSurfaceCatalog.surfaces[0]!.family],
);
checkLayerDecoder(threePom);

const pomFunctions = [
  ...readRepo('packages/library/sdk/shader-core/terrainPom.core.glsl').matchAll(
    /(?:float|vec2) (ashfoxPom\w+)\(/g,
  ),
];
assert.ok(pomFunctions.length >= 7);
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
assert.equal(floraCoverage(STOCK_QUALITY.mobile, 4), false);
assert.equal(floraCoverage(STOCK_QUALITY.high, 2), true);
{
  const tiers = ['mobile', 'balanced', 'high', 'ultra'] as const;
  assert.equal(STOCK_QUALITY.mobile.pomSteps, 0);
  assert.equal(STOCK_QUALITY.mobile.pomShadowSteps, 0);
  assert.ok(STOCK_QUALITY.balanced.pomSteps > 4);
  assert.ok(STOCK_QUALITY.balanced.pomShadowSteps > 0);
  for (let i = 1; i < tiers.length; i += 1) {
    assert.ok(STOCK_QUALITY[tiers[i]!].pomSteps > STOCK_QUALITY[tiers[i - 1]!].pomSteps);
    assert.ok(
      STOCK_QUALITY[tiers[i]!].pomShadowSteps > STOCK_QUALITY[tiers[i - 1]!].pomShadowSteps,
    );
  }
}

// 1b. Look C post contract, tier budgets, invalid-input diagnostics & cross-engine parity.
let giActiveJs = '';
let giEmptyJs = '';
let giNoneJs = '';
let nodeEsmOuts: [string, string, string] = ['', '', ''];
const producerSubsets: [string, string][] = [];
{
  const ok = { version: 1, width: 1920, height: 1080, nearM: 0.25, farM: 400 };
  const bad = { ...ok, version: 9, width: 0, nearM: 5, farM: 2, linearColor: false };
  const bad2 = {
    ...bad,
    normalSpace: 'world' as const,
    exposureEv: NaN,
    formats: { sceneColor: 'RGBA8' as const },
  };
  const res = post.validatePostFrameInput(bad2);
  const codes = 'version extent depth exposure color_space normal_space format'.split(' ');
  assert.equal(post.POST_CONTRACT_VERSION, 1);
  assert.equal(post.validatePostFrameInput(ok).ok, true);
  assert.deepEqual(
    [res.ok, res.diagnostics.map((d) => d.code)],
    [false, codes.map((c) => `post.${c}`)],
  );
  const cut = { historyValid: true, resized: false, tierChanged: false, cameraCut: true };
  assert.equal(post.shouldResetPostHistory(cut), true);
  assert.equal(post.shouldResetPostHistory({ ...cut, cameraCut: false, worldChanged: true }), true);
  assert.equal(
    post.shouldResetPostHistory({ ...cut, cameraCut: false, invalidHistory: true }),
    true,
  );
  assert.throws(() => post.planPostTargets(1920 * 1080, 1, 'balanced'), /tier budget/);
  assert.deepEqual(
    ['mobile', 'balanced', 'high', 'ultra'].map(
      (t) => STOCK_QUALITY[t as LookQualityTier].sampling.jitterFrames,
    ),
    [0, 8, 16, 32],
  );
  const ev60 = Array.from({ length: 60 }).reduce<number>(
    (v) => post.adaptExposureEv(v, -2, 1 / 60),
    2,
  );
  assert.ok(
    Math.abs(ev60 - post.adaptExposureEv(2, -2, 1)) < 1e-6 &&
      Math.abs(post.adaptExposureEv(2, -2, 0.5) - 2) >
        Math.abs(post.adaptExposureEv(-2, 2, 0.5) + 2) &&
      post.validateAutoExposureConfig({ ...post.DEFAULT_AUTO_EXPOSURE, maxEv: -8 }).length > 0 &&
      post.jitterOffsetPx(3, 16).every((v) => v >= -0.5 && v <= 0.5),
  );
  const three = readEmbeddedSource('three/adapters/v185/shaders/post.glsl');
  const syms =
    'AgxLinear BloomThreshold SsrWeight SsrHitValid ClipAabb BilateralWeight GtaoSliceOccl LinearToSrgb LogLum TargetEv AdaptEv MotionUv ReliefMotionUv RgbToYCoCg TaaAlpha TaaResolve'.split(
      ' ',
    );
  assert.ok(
    syms.every((k) => three.includes(`ashfoxPost${k}`)) && !three.includes('ashfoxMulMat4Vec4'),
  );
  const bevyAll = generateRuntimeSdk('bevy', ['m']);
  assert.ok(bevyAll.some((f) => f.fileName === 'bevy/Cargo.toml'));
  assert.ok(bevyAll.some((f) => f.fileName === 'bevy/src/hooks.rs'));
  const profile = bevyAll.find((f) => f.fileName === 'bevy/look/src/bloom.rs')!;
  assert.equal(profile.content, readRepo(`packages/library/sdk/${profile.fileName}`));
  // A module of a crate that the list leaves out breaks the emitted workspace.
  const emitted = new Set(bevyAll.map((f) => f.fileName));
  for (const crate of ['bevy', 'spatial', 'voxel-core']) {
    const sources = fs.readdirSync(`packages/library/sdk/${crate}`, {
      recursive: true,
      encoding: 'utf8',
    });
    const shipped = /^(?!(?:examples\/)?target\/)(.*\/)?(src|examples)\/.*\.(rs|wgsl)$/;
    assert.ok(emitted.has(`${crate}/Cargo.toml`));
    assert.deepEqual(
      sources.filter((f) => shipped.test(f) && !emitted.has(`${crate}/${f}`)),
      [],
    );
  }
  // Every Three.js example is delivered, and reaches only delivered files.
  const threeFiles = new Map(
    generateRuntimeSdk('three', ['m']).map((f) => [f.fileName, f.content] as const),
  );
  const examples = fs
    .readdirSync('packages/library/sdk/three/examples', { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'));
  assert.ok(examples.includes('session.ts'));
  for (const file of examples.map((f) => `examples/${f}`)) {
    const imports = ts.preProcessFile(threeFiles.get(file)!).importedFiles.map((f) => f.fileName);
    for (const name of imports.filter((n) => n.startsWith('.'))) {
      const target = path.posix.join(path.posix.dirname(file), name);
      assert.ok(
        ['.ts', '/index.ts'].some((end) => threeFiles.has(target + end)),
        `${file}: ${name}`,
      );
    }
  }
  // 1c. Phase 2 producer inventory, nested shader aliases, execution, removal & fail-closed errors.
  const host = globalThis as { ASHFOX_SDK_LIBRARY?: Readonly<Record<string, string | undefined>> };
  const baseLib = host.ASHFOX_SDK_LIBRARY!;
  const emptyLib = Object.fromEntries(
    Object.entries(baseLib).filter(([k]) => !/\/(voxelGi|sunVisibility|depthSurface)\//u.test(k)),
  );
  const withLib = (extra: Record<string, string | undefined>, fn: () => void): void => {
    host.ASHFOX_SDK_LIBRARY = { ...emptyLib, ...extra };
    try {
      fn();
    } finally {
      host.ASHFOX_SDK_LIBRARY = baseLib;
    }
  };
  const sh = (m: string, f: string): string => `three/adapters/v185/shaders/${m}/${f}`;
  const emit3 = (): string =>
    generateRuntimeSdk('three', ['m']).find((f) => f.fileName === 'ashfox-three.ts')!.content;
  const toEsm = (src: string) =>
    ts.transpileModule(src, { compilerOptions: { module: 99, target: 9, esModuleInterop: true } })
      .outputText;
  const fxGi = {
    'three/core/voxelGi/index.ts':
      'export const createThreeVoxelGiPass = () => ({ __disposed: 0, atlasWidth: 1, atlasHeight: 1, estimatedBytes: 0, activeBrickCount: () => 0, getTextures: () => ({}), propagate() {}, setTier() {}, warmup() {}, dispose() { this.__disposed += 1; } });',
  };
  const fxSun = {
    [sh('sunVisibility', 'fullscreen.vert.glsl')]: '/*sv_v*/',
    [sh('sunVisibility', 'sunVisibility.glsl')]: '/*sv_c*/',
    [sh('sunVisibility', 'shafts.frag.glsl')]: '/*sv_s*/',
    [sh('sunVisibility', 'shaftUpsample.frag.glsl')]: '/*sv_u*/',
    'three/core/sunVisibility/index.ts':
      "import a from '../../adapters/v185/shaders/sunVisibility/fullscreen.vert.glsl';\nimport b from '../../adapters/v185/shaders/sunVisibility/sunVisibility.glsl';\nimport c from '../../adapters/v185/shaders/sunVisibility/shafts.frag.glsl';\nimport d from '../../adapters/v185/shaders/sunVisibility/shaftUpsample.frag.glsl';\nexport class SunVisibilityPass { active = false; shaders = [a, b, c, d]; uniforms = {}; hookObject = new THREE.Mesh(); attachToGroup() {} dispose() {} }\nexport function registerWorldSunVisibilityPass() {}\nexport function getWorldSunVisibilityPass() { return undefined; }",
  };
  const fxDs = {
    'three/core/depthSurface/index.ts': 'export class ThreeWaterSnapshotPool { dispose() {} }',
  };
  withLib({}, () => {
    nodeEsmOuts[0] = emit3();
  });
  withLib(fxSun, () => {
    nodeEsmOuts[1] = emit3();
  });
  withLib({ ...fxDs, ...fxSun, ...fxGi }, () => {
    nodeEsmOuts[2] = emit3();
  });
  withLib(fxGi, () => assert.ok(emit3().includes('__disposed')));
  withLib({}, () => assert.ok(!emit3().includes('__disposed')));
  const transpile3 = () => resolveSimulationModule(toEsm(emit3()));
  // The runtime part loads a world with water, which draws with the real depth surface.
  const depth = Object.entries(baseLib).filter(([k]) => k.includes('/depthSurface/'));
  withLib(
    {
      ...Object.fromEntries(depth),
      'three/core/voxelGi/index.ts':
        'export const createThreeVoxelGiPass = (_r: unknown, tier = "high") => { const w = 800, h = 80; const g = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h); const sh = [0, 1, 2].map(() => new THREE.DataTexture(new Uint8Array(w * h * 4), w, h)); for (let i = 0; i < w * h; i += 1) { g.image.data[i * 4 + 2] = 255; g.image.data[i * 4 + 3] = 255; } g.needsUpdate = true; const slots = new Map<string, number>(); const free = Array.from({ length: 64 }, (_, i) => 63 - i); let extBricks = 1; let curTier = tier; let disposed = 0; const write = (slot: number, b: any) => { const c = slot % 8, r = Math.floor(slot / 8); for (let z = 0; z < 10; z += 1) for (let y = 0; y < 10; y += 1) for (let x = 0; x < 10; x += 1) { const ci = (z * 10 + x) * 10 + y; const pi = ((r * 10 + z) * w + c * 100 + y * 10 + x) * 4; sh[0].image.data[pi] = b ? Math.round(b.shR[ci * 4] * 255) : 0; sh[1].image.data[pi] = b ? Math.round(b.shG[ci * 4] * 255) : 0; sh[2].image.data[pi] = b ? Math.round(b.shB[ci * 4] * 255) : 0; sh[0].image.data[pi + 3] = sh[1].image.data[pi + 3] = sh[2].image.data[pi + 3] = 255; } for (const t of sh) t.needsUpdate = true; }; const p: any = { __props: 0, __disposed: 0, __uploads: 0, __evicted: [] as string[], __tier: curTier, __tiers: [curTier], __setBricks(n: number) { extBricks = n; }, atlasWidth: w, atlasHeight: h, estimatedBytes: 0, activeBrickCount: () => (slots.size > 0 ? slots.size : extBricks), getTextures: () => ({ shR: sh[0], shG: sh[1], shB: sh[2], geomOpacity: g }), uploadBrick(b: any) { const k = `${Math.trunc(b.cx)}:${Math.trunc(b.cy)}:${Math.trunc(b.cz)}`; let s = slots.get(k); if (s === undefined) { s = free.pop(); if (s === undefined) return -1; slots.set(k, s); } write(s, b); p.__uploads += 1; extBricks = slots.size; return s; }, evictBrick(cx: number, cy: number, cz: number) { const k = `${Math.trunc(cx)}:${Math.trunc(cy)}:${Math.trunc(cz)}`; const s = slots.get(k); if (s === undefined) return false; slots.delete(k); free.push(s); write(s, null); p.__evicted.push(k); extBricks = slots.size; return true; }, propagate() { p.__props += 1; }, async decodeChunk(c: any) { if (!(await c.readBytes(c.giBinPath))) return null; const none = new Float32Array(4000); return { bricks: [{ cx: c.cx, cy: 0, cz: c.cz, opacity: none, shR: none, shG: none, shB: none }] }; }, setTier(t: string) { curTier = t; p.__tier = t; p.__tiers.push(t); }, warmup() {}, dispose() { if (disposed) return; disposed = 1; p.__disposed += 1; g.dispose(); for (const t of sh) t.dispose(); slots.clear(); } }; return p; };',
      'three/core/sunVisibility/index.ts':
        'export class SunVisibilityPass { active = true; __cascades = 0; hookObject = new THREE.Mesh(); uniforms = { uAshfoxSunDepthAtlas: { value: null }, uAshfoxSunVisReady: { value: 1 }, uAshfoxSunVisTier: { value: new THREE.Vector4() }, uAshfoxSunVisParams: { value: new THREE.Vector4() }, uAshfoxCascadeOrtho: { value: [] }, uAshfoxCascadeSplits: { value: new THREE.Vector4() }, uAshfoxCloudShadow: { value: new THREE.Vector4() }, uAshfoxCloudStorm: { value: 0 }, uAshfoxSunVisDir: { value: new THREE.Vector4(0, 1, 0, 0) }, uAshfoxSunVisSunColor: { value: new THREE.Color() }, uAshfoxShaftParams: { value: new THREE.Vector4() } }; attachToGroup() {} ensureAtlas() {} updateFromAtmosphere() {} syncCascadeDepth() { this.__cascades += 1; return 0; } renderShafts() { return null; } compositeShafts() {} getShaftTarget() { return null; } getMetrics() { return { active: true, atlasBytes: 0, shaftBytes: 0, totalBytes: 0, depthSyncCount: this.__cascades, shaftRenderCount: 0, resizes: 0 }; } dispose() {} }\nexport function registerWorldSunVisibilityPass() {}\nexport function getWorldSunVisibilityPass() { return undefined; }',
    },
    () => {
      giActiveJs = transpile3();
    },
  );
  withLib(fxGi, () => {
    giEmptyJs = transpile3();
  });
  withLib({}, () => {
    giNoneJs = transpile3();
  });
  const pDir = path.resolve(__dirname, '../../../library/sdk/three/core');
  const prodPath = path.join(pDir, 'temporalCamera/producers.ts');
  const framePath = path.join(pDir, 'temporalCamera/frameBindings.ts');
  const tcOpts: ts.CompilerOptions = {
    strict: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
  };
  const vStubs: Record<string, string> = {
    [path.join(pDir, 'voxelGi/index.ts')]:
      'import type { Phase2VoxelGiProducer } from "../temporalCamera/frameBindings"; export declare const createThreeVoxelGiPass: (_r: unknown, _t: unknown) => Phase2VoxelGiProducer & { warmup(): void };',
    [path.join(pDir, 'sunVisibility/index.ts')]:
      'import type { Phase2SunVisibilityProducer } from "../temporalCamera/frameBindings"; export declare const SunVisibilityPass: new (_t: unknown) => Phase2SunVisibilityProducer; export declare function registerWorldSunVisibilityPass(_r: unknown, _p: unknown): void;',
    [path.join(pDir, 'depthSurface/index.ts')]:
      'import type { Phase2DepthSurfaceProducer } from "../temporalCamera/frameBindings"; export declare const ThreeWaterSnapshotPool: new () => Phase2DepthSurfaceProducer;',
  };
  const baseHost = ts.createCompilerHost(tcOpts);
  const full3 = emit3();
  const leafDecls = [
    'LEAF_BLOCK_VERT_PARS',
    'LEAF_BLOCK_VERT_BODY',
    'LEAF_BLOCK_SSS_FRAG_PARS',
    'LEAF_BLOCK_SSS_FRAG_BODY',
  ];
  for (const name of leafDecls) {
    assert.equal(
      (full3.match(new RegExp(`^export const ${name} =`, 'gm')) ?? []).length,
      1,
      `${name} must be declared once`,
    );
    const declAt = full3.indexOf(`export const ${name} =`);
    const useAt = full3.indexOf(name, declAt + name.length + 14);
    assert.ok(declAt >= 0 && useAt > declAt, `${name} must be declared before use`);
  }
  const sdkPath = path.resolve(pDir, '__emitted_ashfox_three.ts');
  const appPath = path.resolve(pDir, '__consumer.ts');
  const sdkFiles: Record<string, string> = {
    [sdkPath]: full3,
    [path.resolve(pDir, '../adapters/v185/ashfox-simulation.d.mts')]:
      baseLib['ashfox-simulation.d.mts']!,
    [appPath]:
      "import type * as T from 'three';\nimport { createAshfoxRuntime } from './__emitted_ashfox_three';\nexport const go = async (s: T.Scene, r: T.WebGLRenderer, u: string) => createAshfoxRuntime({ scene: s, renderer: r }).loadWorld(u, { transcoder: { jsUrl: '/a.js', wasmUrl: '/a.wasm' } });",
  };
  const sdkOpts = {
    ...tcOpts,
    noUnusedLocals: false,
    noUnusedParameters: false,
    esModuleInterop: true,
    typeRoots: [path.resolve(__dirname, '../../../../node_modules/@types')],
  };
  const sdkHost: ts.CompilerHost = {
    ...baseHost,
    fileExists: (f) => path.resolve(f) in sdkFiles || baseHost.fileExists(f),
    getSourceFile: (f, lang) => {
      const text = sdkFiles[path.resolve(f)];
      return text !== undefined
        ? ts.createSourceFile(f, text, lang)
        : baseHost.getSourceFile(f, lang);
    },
    resolveModuleNames: (names, file) =>
      names.map(
        (n) =>
          ts.resolveModuleName(
            n,
            path.resolve(file) === sdkPath ? path.join(pDir, '../adapters/v185/index.ts') : file,
            sdkOpts,
            sdkHost,
          ).resolvedModule,
      ),
  };
  const sdkErrs = ts
    .getPreEmitDiagnostics(ts.createProgram([sdkPath, appPath], sdkOpts, sdkHost))
    .map((d) => {
      const file = d.file ? path.basename(d.file.fileName) : '';
      return `TS${d.code} ${file}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
  assert.deepEqual(sdkErrs, [], 'emitted ashfox-three.ts and consumer failed strict typecheck');
  // Only the virtual producers change. Reuse the real source files across strict checks.
  let previous: ts.Program | undefined;
  for (const [label, extra] of [
    ['empty', {}],
    ['voxelGi', fxGi],
    ['sunVisibility', fxSun],
    ['depthSurface', fxDs],
    ['gi+sun', { ...fxGi, ...fxSun }],
    ['gi+ds', { ...fxGi, ...fxDs }],
    ['sun+ds', { ...fxSun, ...fxDs }],
    ['all', { ...fxGi, ...fxSun, ...fxDs }],
  ] as [string, Record<string, string | undefined>][]) {
    withLib(extra, () => {
      const code = renderThreeProducerRegistry(discoverLookPhase2Inventory('three', 'v185'), {
        mode: 'module',
      });
      producerSubsets.push([label, code]);
      const vFiles: Record<string, string> = { ...vStubs, [prodPath]: code };
      const host: ts.CompilerHost = {
        ...baseHost,
        directoryExists: (d) =>
          Object.keys(vFiles).some((k) => path.dirname(k) === path.resolve(d)) ||
          (baseHost.directoryExists?.(d) ?? false),
        fileExists: (f) => path.resolve(f) in vFiles || baseHost.fileExists(f),
        readFile: (f) => vFiles[path.resolve(f)] ?? baseHost.readFile(f),
        getSourceFile: (f, lang) => {
          const text = vFiles[path.resolve(f)];
          return text !== undefined
            ? ts.createSourceFile(f, text, lang)
            : (previous?.getSourceFile(f) ?? baseHost.getSourceFile(f, lang));
        },
      };
      previous = ts.createProgram([framePath, prodPath], tcOpts, host, previous);
      const errs = ts
        .getPreEmitDiagnostics(previous)
        .map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
      assert.deepEqual(errs, [], `producers.ts subset "${label}" failed typecheck`);
    });
  }
  for (const [extra, re] of [
    [
      { ...fxGi, [sh('voxelGi', 'a-b.glsl')]: 'x', [sh('voxelGi', 'a_b.glsl')]: 'y' },
      /Duplicate Phase 2/,
    ],
    [{ [sh('voxelGi', 'empty.glsl')]: '   ' }, /Empty Phase 2/],
    [{ [sh('voxelGi', 'miss.glsl')]: undefined }, /Missing SDK library file/],
    [{ [sh('voxelGi', 'bad.txt')]: 'x' }, /Unexpected Phase 2/],
    [{ 'three/core/voxelGi/bad.glsl': 'x' }, /Unexpected Phase 2/],
    [{ [sh('voxelGi', 'only.glsl')]: '/*x*/' }, /Partial Phase 2/],
    [{ 'three/core/voxelGi/index.ts': 'export const wrong = 1;' }, /Missing required Phase 2/],
    [
      {
        'three/core/voxelGi/index.ts':
          "import g from '../../adapters/v185/shaders/voxelGi/nope.glsl';\nexport const createThreeVoxelGiPass = () => g;",
      },
      /Unresolved shader import/,
    ],
    [
      {
        'three/core/voxelGi/index.ts':
          "import g from '../../../../escape.glsl';\nexport const createThreeVoxelGiPass = () => g;",
      },
      /Out-of-root shader import/,
    ],
    [
      {
        [sh('voxelGi', 'Dup.glsl')]: 'a',
        [sh('voxelGi', 'dup.glsl')]: 'b',
        'three/core/voxelGi/index.ts':
          "import g from '../../adapters/v185/shaders/voxelGi/dup.glsl';\nexport const createThreeVoxelGiPass = () => g;",
      },
      /Ambiguous shader import/,
    ],
    [
      {
        [sh('voxelGi', 'a.glsl')]: 'a',
        [sh('voxelGi', 'b.glsl')]: 'b',
        'three/core/voxelGi/index.ts':
          "import g from '../../adapters/v185/shaders/voxelGi/a.glsl';\nimport g from '../../adapters/v185/shaders/voxelGi/b.glsl';\nexport const createThreeVoxelGiPass = () => g;",
      },
      /Ambiguous shader alias/,
    ],
  ] as [Record<string, string | undefined>, RegExp][]) {
    withLib(extra, () => assert.throws(emit3, re));
  }
}

const runEsmModule = async <T, P = unknown>(source: string, payload: P): Promise<T> => {
  const code = await bundleBrowserModule(source);
  return getSharedChrome().withPage(
    async (page) => (
      await page.evaluate(code),
      page.evaluate<T>(`globalThis.__ashfoxRun(${JSON.stringify(payload)})`)
    ),
  );
};

// 1f. The emitted Three.js light decoder on the shared samples, then once per changed spec field.
const checkLightDecoder = async (sdk: string): Promise<void> => {
  const fields = Object.values(loadSpecContract()).flatMap(({ values, engines }) =>
    Object.entries(values).map(([field, value]) => {
      const lines = sdk.match(new RegExp(`^ +${field}: .+,$`, 'gmu')) ?? [];
      assert.equal(lines.length, 1, `${field} needs one emitted definition`);
      return {
        field,
        edit: [lines[0], `${field}: ${value + 1},`],
        capability: engines.three[field],
      };
    }),
  );
  const decoded = await runEsmModule<{ shader: string; rows: number[][] }[]>(
    `
    import * as THREE from 'three';
    export async function run({ sdk, edits, samples }) {
      globalThis.__ashfoxT = THREE;
      const renderer = new THREE.WebGLRenderer();
      renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Light decoder: ' + gl.getShaderInfoLog(vs) + gl.getShaderInfoLog(fs)); };
      const target = new THREE.WebGLRenderTarget(samples.length, 1, { type: THREE.FloatType });
      renderer.setRenderTarget(target);
      const decode = async (js) => {
        const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
        const { shaders } = (await import(url)).threeAdapter();
        URL.revokeObjectURL(url);
        const { bakeVertPars, bakeVertBody, bakeFragPars, bakeFragBody } = shaders.shadowBake;
        const vertexShader = bakeVertPars + '\\nconst float voxelWeight = 1.0; void main() {\\n' + bakeVertBody +
          '\\ngl_Position = vec4(position, 1.0); gl_PointSize = 1.0; }';
        const fragmentShader = shaders.lightBakeHeader() + bakeFragPars +
          '\\nstruct Surface { vec3 diffuseColor; }; void main() { Surface material = Surface(vec3(1.0));\\n' +
          bakeFragBody + '\\ngl_FragColor = vec4(material.diffuseColor, 1.0); }';
        const rows = [];
        // The second corner takes the same tint bytes from its own channel.
        for (const corner of [false, true]) {
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute('position', new THREE.Float32BufferAttribute(samples.flatMap((_, i) => [(2 * i + 1) / samples.length - 1, 0, 0]), 3));
          geometry.setAttribute('_light_st', new THREE.Uint8BufferAttribute(samples.flatMap(([tint, ...rest]) => corner ? [0, tint, 0, 0] : [tint, ...rest]), 4));
          const defines = { ASHFOX_HAS_LIGHT_BAKE: 1, ...(corner && { ASHFOX_VOXEL_CORNERS: 1 }) };
          const material = new THREE.ShaderMaterial({ vertexShader, fragmentShader, defines, uniforms: { uAshfoxStageLightScale: { value: 1 } } });
          const points = new THREE.Points(geometry, material);
          points.frustumCulled = false;
          renderer.render(points, new THREE.Camera());
          const pixels = new Float32Array(samples.length * 4);
          renderer.readRenderTargetPixels(target, 0, 0, samples.length, 1, pixels);
          for (let i = 0; i < pixels.length; i += 4) rows.push([...pixels.subarray(i, i + 3)]);
          geometry.dispose(); material.dispose();
        }
        return { shader: vertexShader + fragmentShader, rows };
      };
      try { const out = []; for (const [from, to] of [['', ''], ...edits]) out.push(await decode(sdk.replace(from, to))); return out; }
      finally { target.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
    }`,
    {
      sdk: sdk
        .replace(/^import \* as THREE from 'three';$/mu, 'const THREE = globalThis.__ashfoxT;')
        .replace(/^import (?:\* as )?(\{?[^'{}]+\}?) from 'three\/[^']+';$/gmu, 'const $1 = {};'),
      edits: fields.map(({ edit }) => edit),
      samples: vectors.light.map(([bytes]) => bytes),
    },
  );
  // Bevy refuses the three invalid samples. Three.js masks their bits and clamps the multiplier.
  const invalid = [
    [1, 1, 1],
    [1, 1, 1],
    [1.35, 1, 1],
  ][Symbol.iterator]();
  const tints = vectors.light.map(([, levels]) => levels?.slice(0, 3) ?? invalid.next().value!);
  const expected = [...tints, ...tints];
  const correct = ({ rows }: { rows: number[][] }) =>
    rows.length === expected.length &&
    rows.every((row, i) => row.every((v, c) => Math.abs(v - expected[i]![c]!) < 1e-5));
  const [base, ...changed] = decoded;
  assert.ok(correct(base!), `light samples decode to ${JSON.stringify(base!.rows)}`);
  for (const [i, { field, capability }] of fields.entries()) {
    if (capability === 'unsupported')
      assert.deepEqual(changed[i], base, `${field} is unsupported but changes the decoder`);
    else assert.ok(!correct(changed[i]!), `${field} does not reach the decoded light`);
  }
};

// 2. Real Chrome WebGL2 execution of shipped terrainPom.core.glsl + Three.js POM & flora binding.
registerTest(
  (async () => {
    // 1e. Queued template acquisitions stay live and release every reservation (#3725).
    for (const override of [false, true]) {
      const [calls, loads] = [[] as string[], {} as Record<string, (mode?: string) => void>];
      const broken = new Set<string>();
      let loadSignal: AbortSignal | undefined;
      const load = (url: string, signal?: AbortSignal) => {
        loadSignal = signal;
        calls.push(url);
        if (broken.delete(url)) throw new Error('sync');
        return new Promise<ThreeGltf>((ok, no) => {
          loads[url] = (ashfoxBlendMode) => {
            const mat = Object.assign(new THREE.Material(), { userData: { ashfoxBlendMode } });
            const scene = new THREE.Group().add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
            return url === 'bad'
              ? no(new Error('bad'))
              : ok(Object.assign({} as ThreeGltf, { scene, animations: [] }));
          };
        });
      };
      const loader = { loadAsync: override ? assert.fail : load };
      const cache = createTemplateCache(loader, { maxEntries: 1 });
      const get = (url: string, signal?: AbortSignal) =>
        cache.acquire(url, { signal, load: override ? load : undefined });
      type Got = ReturnType<typeof get>;
      const turn = () => new Promise<void>((r) => setImmediate(r));
      // A stalled acquisition fails here instead of leaving the run with nothing to wait on.
      const soon = (p: Got) => Promise.race([p, turn().then(() => assert.fail('stalled'))]);
      const done = async (url: string, p: Got) => (loads[url]!(), cache.release(await soon(p)));
      const aborted = (p: Got) => assert.rejects(soon(p), { name: 'AbortError' });
      const started = async (...urls: string[]) => {
        await turn();
        assert.deepEqual(calls.splice(0), urls);
      };
      for (let cycle = 0; cycle < 2; cycle += 1) {
        const acs = [0, 1, 2, 3].map(() => new AbortController());
        const [s0, s1, s2, s3] = acs.map((ac) => ac.signal);
        // A canceled waiter settles while A is in flight; its failure admits one shared load.
        const [a, b, c1, c2] = [get('bad'), get('k', s0), get('k', s1), get('k')];
        acs[0]!.abort();
        await aborted(b);
        loads.bad!();
        await assert.rejects(a, /bad/);
        await started('bad', 'k');
        acs[1]!.abort();
        await aborted(c1);
        if (override) assert.equal(loadSignal?.aborted, false);
        await done('k', c2);
        // A synchronous throw and a failed preparation release once, then the retry succeeds.
        broken.add('sync');
        for (const [url, mode] of [['sync'], ['prep', 'unknown']] as const) {
          const [failed, next] = [get(url), get('next')];
          if (mode) loads[url]!(mode);
          await assert.rejects(failed, /sync|ashfoxBlendMode/);
          await started(url, 'next');
          await done('next', next);
          const retry = get(url);
          await started(url);
          await done(url, retry);
        }
        // A canceled cache hit frees its pin, and the canceled load behind it never starts.
        const held = get('held');
        loads.held!();
        const first = await held;
        const [hit, g, h] = [get('held', s2), get('g', s2), get('h')];
        cache.release(first);
        acs[2]!.abort();
        await Promise.all([aborted(hit), aborted(g), started('held', 'h')]);
        // Abort after admission: the loader ignores the signal, so its result is dropped.
        loads.h!();
        const holder = await h;
        const [e, f] = [get('e', s3), get('f')];
        cache.release(holder);
        acs[3]!.abort();
        await Promise.all([aborted(e), started('e')]);
        if (override) assert.equal(loadSignal?.aborted, true);
        loads.e!();
        await started('f');
        await done('f', f);
        cache.invalidate();
        const { ready, heldBytes, highWaterEntries } = cache.stats();
        const listeners = acs.flatMap((ac) => getEventListeners(ac.signal, 'abort'));
        assert.deepEqual([ready, heldBytes, highWaterEntries, listeners], [0, 0, 1, []]);
      }
      // Dispose rejects what still waits.
      const [, waiting] = [get('held'), get('b')];
      cache.dispose();
      await assert.rejects(soon(waiting), /disposed/);
      // Byte pressure holds Z behind a retained template.
      const tight = createTemplateCache({ loadAsync: load }, { maxBytes: 840 });
      const kept = tight.acquire('a');
      loads.a!();
      const [retained] = [await kept, tight.acquire('z')];
      await started('held', 'a');
      tight.release(retained);
      await started('z');
      tight.dispose();
    }
    // 1d. Pending-only GI unload resumes blocked resident work (#3150).
    {
      const [store, slots] = [new GiResidencyStore(), new Set<string>()];
      const [decoded, uploaded, evicts] = [[] as string[], [] as string[], [] as string[]];
      let [defer, stale] = [false, undefined as ((v: Phase2VoxelGiBrick[]) => void) | undefined];
      const [z, m] = [
        new Float32Array(0),
        { cx: 0, cz: 0, boundsMin: [0, 0, 0] as const, boundsMax: [1, 1, 1] as const },
      ];
      const sh = {
        opacity: z,
        transmittance: z,
        skyVisibility: z,
        albedo: z,
        shR: z,
        shG: z,
        shB: z,
      };
      const br = (k: string): Phase2VoxelGiBrick => ({ cx: 'ABC'.indexOf(k), cy: 0, cz: 0, ...sh });
      const ch = (key: string): Phase2VoxelGiChunkInput => ({
        key,
        ...m,
        root: new THREE.Object3D(),
        meta: m,
        worldMatrix: new THREE.Matrix4(),
        readBytes: async () => undefined,
      });
      const tex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const gi: Phase2VoxelGiProducer = {
        atlasWidth: 1,
        atlasHeight: 1,
        estimatedBytes: 0,
        activeBrickCount: () => slots.size,
        getTextures: () => ({ shR: tex, shG: tex, shB: tex, geomOpacity: tex }),
        decodeChunk: (i) => {
          decoded.push(i.key);
          return defer ? new Promise((r) => (stale = r)) : Promise.resolve([br(i.key)]);
        },
        uploadBrick: (b) => {
          const k = `${b.cx}:${b.cy}:${b.cz}`;
          if (!slots.has(k) && slots.size >= 1) return -1;
          slots.add(k);
          uploaded.push(k);
          return 0;
        },
        evictBrick: (cx, cy, cz) => {
          evicts.push(`${cx}:${cy}:${cz}`);
          return slots.delete(`${cx}:${cy}:${cz}`);
        },
        propagate() {},
        setTier() {},
        dispose() {},
      };
      const [noop, active] = [() => {}, () => gi];
      const tick = async () => {
        for (let i = 0; i < 5; i += 1) {
          await Promise.resolve();
          store.drainAll(gi);
        }
      };
      for (const k of ['A', 'B', 'C']) store.commit(ch(k), gi, active, noop);
      await tick();
      assert.deepEqual([[...slots], decoded, uploaded], [['0:0:0'], ['A', 'B', 'C'], ['0:0:0']]);
      store.unload('A', gi, active, noop);
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual([[...slots], store.hasPending(), store.hasInFlight(gi)], [[], true, false]);
      store.unload('B', gi, active, noop);
      await tick();
      assert.deepEqual(
        [[...slots], store.hasPending(), store.hasInFlight(gi), decoded, uploaded],
        [['2:0:0'], false, false, ['A', 'B', 'C', 'B', 'C'], ['0:0:0', '2:0:0']],
      );
      store.commit(ch('B'), gi, active, noop);
      await tick();
      store.unload('Z', gi, active, noop);
      await tick();
      assert.deepEqual([[...slots], decoded], [['2:0:0'], ['A', 'B', 'C', 'B', 'C', 'B']]);
      defer = true;
      store.unload('C', gi, active, noop);
      store.reset(gi);
      stale?.([br('B')]);
      await tick();
      assert.deepEqual(
        [[...slots], store.hasPending(), store.hasInFlight(gi), uploaded],
        [[], false, false, ['0:0:0', '2:0:0']],
      );
      defer = true;
      store.commit(ch('B'), gi, active, noop);
      const staleOld = stale;
      store.unload('B', gi, active, noop);
      store.commit(ch('B'), gi, active, noop);
      const staleNew = stale;
      staleOld?.([br('C')]);
      await tick();
      staleNew?.([br('B')]);
      await tick();
      evicts.length = 0;
      for (let i = 0; i < 10_000; i += 1) store.unload(`u${i}`, gi, active, noop);
      const churnGen = Reflect.get(store, 'chunkGen').size;
      store.reset(gi);
      assert.deepEqual(
        [evicts, [...slots], store.hasPending(), churnGen, Reflect.get(store, 'chunkGen').size],
        [['1:0:0'], [], false, 0, 0],
      );
      tex.dispose();
    }
    const scalarProbes = [
      `vec4(ashfoxPomTransmission(2.0, 1.0, -1.0), ashfoxPomTransmission(2.0, 1.0, 0.0), ashfoxPomTransmission(2.0, 0.0, 1.0), ashfoxPomTransmission(2.0, 1.0, 1.0))`,
      `vec4(ashfoxPomDepth(0.05, 0.1), ashfoxPomDepth(0.05, 0.35), ashfoxPomAo(1.0), ashfoxPomAo(0.0))`,
      `vec4(ashfoxPomDirectCrevice(1.0, 0.1), ashfoxPomDirectCrevice(1.0, 1.0), ashfoxPomDirectCrevice(0.0, -0.2), ashfoxPomDirectCrevice(0.0, 0.0))`,
      `vec4(ashfoxPomDirectCrevice(0.0, 0.05), ashfoxPomDirectCrevice(0.0, 1.0), ashfoxPomDirectCrevice(0.44, 0.15), ashfoxPomDirectCrevice(0.44, 0.8))`,
    ];
    const clampProbes = [-2, 0, 1].map(
      (tile) =>
        `vec4(ashfoxPomClamp(vec2(${gf(tile + 0.5)},${gf(tile + 0.5)}),vec2(0.02,0.02),0.05,vec4(${gf(tile)},${gf(tile)},${gf(tile + 0.9999)},${gf(tile + 0.9999)})),${gf(tile)},${gf(tile + 0.5)})`,
    );
    const postProbes = [
      `vec4(ashfoxPostSsrWeight(0.85, 0.0, 0.0, 0.7), ashfoxPostSsrWeight(0.85, 1.0, 0.0, 0.7), ashfoxPostSsrHitValid(10.0, 10.2, 0.5, -0.5), ashfoxPostSsrHitValid(10.0, 12.0, 0.5, -0.5))`,
      `vec4(ashfoxPostBloomThreshold(vec3(0.2), 0.72, 0.35).r, ashfoxPostBloomThreshold(vec3(2.0), 0.72, 0.35).r, ashfoxPostHistoryWeight(10.0, 15.0, 0.1, 1.0), ashfoxPostHistoryWeight(10.0, 10.1, 0.1, 1.0))`,
      `vec4(ashfoxPostAgxLinear(vec3(0.18)).r, ashfoxPostAgxLinear(vec3(1.0)).r, ashfoxPostAgxLinear(vec3(4.0)).r, ashfoxPostAgxLinear(vec3(16.0)).r)`,
      `vec4(ashfoxPostClipAabb(vec3(0.1), vec3(0.3), vec3(1.0, 0.2, 0.2)), 1.0)`,
      `vec4(ashfoxPostAdaptEv(2.0, -2.0, 0.5, 1.8, 0.6, -4.0, 4.0), ashfoxPostAdaptEv(-2.0, 2.0, 0.5, 1.8, 0.6, -4.0, 4.0), ashfoxPostTaaAlpha(0.08, 0.0, 0.0, 10.0, 20.0, 1.0, 1.0, 0), ashfoxPostTaaAlpha(0.08, 0.65, 0.0, 10.0, 10.0, 1.0, 1.0, 0))`,
      `vec4(ashfoxPostMotionUv(vec4(0.0, 0.0, 0.5, 1.0), vec4(0.2, -0.4, 0.5, 1.0)), ashfoxPostTargetEv(log(0.18), 0.18, 0.0, -4.0, 4.0), ashfoxPostTargetEv(10.0, 0.18, 0.0, -4.0, 4.0))`,
      `vec4(ashfoxPostWaterFresnel(1.0), ashfoxPostWaterFresnel(0.2), ashfoxPostWaterFresnel(0.0), ashfoxPostStormEnvRadiance(vec3(0.0, 1.0, 0.0), vec3(2.0), vec3(2.0), 0.0, 0.0, 0.02).r)`,
      `vec4(ashfoxPostStormEnvRadiance(vec3(0.0, 0.5, 0.866), vec3(0.001), vec3(0.0004), 0.78, 0.36, 0.02).b, ashfoxPostStormEnvRadiance(vec3(0.0, -0.5, 0.866), vec3(2.0), vec3(2.0), 0.0, 0.0, 0.02).r, 0.0, 1.0)`,
    ];
    const pomGlsl = emitGlslCore('noise', 'surface', 'terrainCrevice', 'terrainPom');
    const deformFn = readEmbeddedSource('three/adapters/v185/shaders/post.glsl').match(
      /vec3 ashfoxDeformOffset[\s\S]*?\n\}/,
    )![0];
    const [sRows, cRows, pRows, wRows] = await runWebgl2Probes([
      {
        label: 'sdkparity-pom-scalar',
        glsl: pomGlsl,
        main: probeSwitch(scalarProbes),
        count: scalarProbes.length,
      },
      {
        label: 'sdkparity-pom-clamp',
        glsl: pomGlsl,
        main: probeSwitch(clampProbes),
        count: clampProbes.length,
      },
      {
        label: 'sdkparity-post-vectors',
        glsl: emitGlslCore('post'),
        main: probeSwitch(postProbes),
        count: postProbes.length,
      },
      {
        label: 'sdkparity-water-deform',
        glsl: `const float uWindAmp = 0.0;\nconst float uIsWater = 1.0;\nconst float uWaveAmplitude = 1.0;\n${deformFn}`,
        main: probeSwitch([
          'vec4(ashfoxDeformOffset(vec3(1.0, 0.0, 1.0), vec2(0.5), 5.0, 2.0).y - ashfoxDeformOffset(vec3(1.0, 0.0, 1.0), vec2(0.5), 5.0, 0.0).y, 0.0, 0.0, 1.0)',
        ]),
        count: 1,
      },
    ]);
    assert.deepEqual(sRows![0]!.slice(0, 3), [1, 1, 1]);
    assert.ok(Math.abs(sRows![0]![3]! - 0.4) < 1e-5);
    assert.equal(sRows![1]![0], 0);
    assert.ok(Math.abs(sRows![1]![2]! - 1.0) < 1e-5);
    assert.ok(Math.abs(sRows![1]![3]! - 0.15) < 1e-5);
    assert.deepEqual(sRows![2], [1, 1, 1, 1]);
    const [deepGrazing, deepOverhead, mortarGrazing, mortarOverhead] = sRows![3]!;
    assert.ok(deepGrazing! >= 0.55 && deepGrazing! < deepOverhead! && deepOverhead! < 1.0);
    assert.ok(mortarGrazing! > 0.7 && mortarGrazing! < mortarOverhead! && mortarOverhead! < 1.0);
    for (const [hx, hy, tile, orig] of cRows!) {
      assert.ok(Math.abs(hx! - orig!) <= 0.0501 && Math.abs(hy! - orig!) <= 0.0501);
      assert.equal(Math.floor(hx!), Math.round(tile!));
    }

    const compiled = await runBrowserModule<{
      readonly threwBadDepth: boolean;
      readonly glErr: number;
    }>(`
      import * as THREE from 'three';
      import { STOCK_QUALITY, type LookQualityTier } from './packages/library/sdk/spec/look';
      import { POM_BOUNDS_ATTRIBUTE } from './packages/library/sdk/spec/surface';
      import { bindWorldRootPom, bindChunkFloraMeshes, floraCoverage } from './packages/library/sdk/three/adapters/v185';
      export async function run() {
        const renderer = new THREE.WebGLRenderer({ antialias: false });
        renderer.setSize(8, 8, false);
        renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
        const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        cam.position.set(0, 0, 4);
        let threwBadDepth = false;
        try {
          for (const tier of Object.keys(STOCK_QUALITY) as LookQualityTier[]) {
            const map = new THREE.DataTexture(new Uint8Array(64).fill(180), 4, 4);
            map.needsUpdate = true;
            const mat = new THREE.MeshPhysicalMaterial({ map, roughnessMap: map });
            mat.userData.ashfoxTerrainArray = { cols: 2, rows: 2, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.05, 0.015] };
            const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
            const scene = new THREE.Scene(); scene.add(new THREE.DirectionalLight(0xffffff, 1)); scene.add(mesh);
            bindWorldRootPom(mesh, mesh, { quality: tier });
            renderer.render(scene, cam);
            mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); map.dispose();

            // Atlas-array structure route (ASHFOX_ATLAS_COUNT) and standalone atlas POM route (USE_AOMAP).
            for (const withLayers of [true, false]) {
              const amap = new THREE.DataTexture(new Uint8Array(64).fill(180), 4, 4);
              amap.needsUpdate = true;
              const amat = new THREE.MeshStandardMaterial({ map: amap, roughnessMap: amap, aoMap: amap });
              amat.userData.pomDepthM = 0.04;
              if (withLayers) {
                amat.userData.ashfoxTerrainArray = {
                  layers: [{ variation: 'none', family:{id:'shale',f0:0.04,clearcoat:0,clearcoatRoughness:0.8,microRoughnessAmp:0.1,foliage:false,weatheringClass:'none',response:[0,0,0,0]},borderLayer:-1,connectClass:0 }],
                  rects: [[0, 0, 1, 1]],
                };
              }
              const ageo = new THREE.BoxGeometry();
              ageo.setAttribute('uv1', ageo.getAttribute('uv').clone());
              ageo.setAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase(), new THREE.Uint16BufferAttribute(new Uint16Array(ageo.getAttribute('position').count * 4), 4, true));
              const amesh = new THREE.Mesh(ageo, amat);
              const ascene = new THREE.Scene(); ascene.add(new THREE.DirectionalLight(0xffffff, 1)); ascene.add(amesh);
              bindWorldRootPom(amesh, amesh, { quality: tier });
              renderer.render(ascene, cam);
              ageo.dispose(); (amesh.material as THREE.Material).dispose(); amat.dispose(); amap.dispose();
            }
          }
          try {
            const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
            const mat = new THREE.MeshPhysicalMaterial({ map, roughnessMap: map });
            mat.userData.ashfoxTerrainArray = { cols: 2, rows: 2, tilePx: 2, layerCount: 2, layers:Array(2).fill({family:${JSON.stringify(testSurfaceCatalog.surfaces[0]!.family)}}), pomDepthM: [0.0501, 0.015] };
            bindWorldRootPom(new THREE.Mesh(new THREE.BoxGeometry(), mat), new THREE.Group(), { quality: 'high' });
          } catch (err) { threwBadDepth = /Invalid terrain layer relief depths/.test(String(err)); }

          const env = { windSpeed: 1, sunColor: { value: new THREE.Color(1, 0.6, 0.25) }, alphaToCoverage: floraCoverage(STOCK_QUALITY.high, 2) };
          const mat = new THREE.MeshStandardMaterial({ alphaTest: 0.5, userData: { ashfoxRole: 'leaf_block' } });
          mat.userData.ashfoxFlora = { windSway: true, swayAmplitude: 0.1 };
          mat.userData.ashfoxSss = { grid: [2, 1], transmission: [0.125, 0.75] };
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
          const scene = new THREE.Scene(); scene.add(mesh);
          bindChunkFloraMeshes(mesh, { value: 0 }, new Map(), undefined, env);
          renderer.render(scene, cam);
          mesh.customDepthMaterial?.dispose(); mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose(); mat.dispose();
          return { threwBadDepth, glErr: renderer.getContext().getError() };
        } finally { renderer.dispose(); renderer.forceContextLoss(); }
      }
    `);
    const [p0, p1, p2, p3, p4, p5, p6, p7] = pRows!;
    assert.ok(p0![0] === 0 && Math.abs(p0![1]! - 0.02275) < 1e-3 && p0![2] === 1 && p0![3] === 0);
    assert.ok(
      Math.abs(p6![0]! - 0.0203732) < 1e-4 &&
        p6![1]! > p6![0]! &&
        Math.abs(p6![2]! - 1) < 1e-5 &&
        Math.abs(p6![3]! - 2) < 1e-4 &&
        p7![0]! > 0.0003 &&
        p7![0]! < 0.001 &&
        Math.abs(p7![1]! - 0.56) < 1e-3,
    );
    assert.ok(p1![0] === 0 && p1![1]! > 1 && p1![2] === 1 && Math.abs(p1![3]! - 0.1) < 1e-5);
    assert.ok(
      p2!.every((v, i) => Math.abs(v - [0.214467, 0.589977, 0.860622, 0.994749][i]!) < 2e-4),
      `canonical AgX ramp=${p2}`,
    );
    assert.ok(p3![0]! <= 0.301 && p3![0]! >= 0.099);
    assert.ok(Math.abs(p4![0]! - post.adaptExposureEv(2, -2, 0.5)) < 1e-4);
    assert.ok(Math.abs(p4![1]! - post.adaptExposureEv(-2, 2, 0.5)) < 1e-4);
    assert.ok(p4![2] === 1 && Math.abs(p4![3]! - 0.65) < 1e-5);
    assert.ok(Math.abs(p5![0]! - 0.1) < 1e-5 && Math.abs(p5![1]! + 0.2) < 1e-5);
    assert.ok(Math.abs(p5![2]!) < 1e-4 && p5![3] === -4);

    await checkLightDecoder(giNoneJs);
    const giRes = await runEsmModule<{
      maxUnits: number;
      emptySamplers: number;
      activeSamplers: number;
      totalSamplers: number;
      linked: boolean;
      err: string;
      bricks: [boolean, boolean];
      once: {
        order: string[];
        r1: [number, number];
        r2: [number, number];
        implicit: [number, number];
        override: [number, number, number];
        standalone: [boolean, boolean, string[]];
        csm: number;
        empty: number;
        disposed: [number, number, number];
      };
      lifecycle: {
        s101: [number, boolean, number, boolean, number, number, boolean, number];
        tiers: [boolean, number, boolean, number, boolean, number, number, boolean, number, number];
        stream: [number, boolean, boolean, boolean, boolean, number];
        resetOk: unknown[];
        sample: [boolean, boolean, boolean, number];
      };
      leafOk: boolean;
      fg: { rows: string[]; exp: string[]; metaClean: boolean; glErr: number };
    }>(
      `import * as THREE from 'three';
      import { LookPostOutput } from './packages/render-core/src/lookPost';
      import { AshfoxPostGraph } from './packages/library/sdk/three/adapters/v185';
      import { createKtx2Reader } from './packages/library/sdk/three/adapters/v185/ktx2Reader';
      import { CapsuleMotion, CapsuleControl } from './packages/library/sdk/three/examples/gameplay/control';
      import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
      import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
      ${REGIONAL_PAGE}
      export async function run(p: { activeJs: string; emptyJs: string; noneJs: string; fixture: any }) {
        const { fetchFn, transcoder, files } = await regionalPage(p.fixture);
        const renderer = new THREE.WebGLRenderer({ antialias: false });
        renderer.setSize(8, 8, false);
        const gl = renderer.getContext();
        const valid = [...files].find(([path]) => path.endsWith('.ktx2'))![1];
        const bad = valid.slice(0, 12);
        const wasmUrl = URL.createObjectURL(new Blob([bad]));
        const brokenReader = createKtx2Reader(renderer, { ...transcoder, wasmUrl, maxWorkers: 1 });
        const read = (reader, bytes = valid) => reader.read(bytes, { srgb: true });
        const expectFailure = async () => {
          const message = await read(brokenReader).then(() => '', e => e.message);
          if (!/wasm|WebAssembly/i.test(message)) throw Error('Expected Basis failure, received ' + message);
        };
        try {
          await Promise.all([expectFailure(), expectFailure()]);
          await expectFailure();
        } finally { brokenReader.dispose(); URL.revokeObjectURL(wasmUrl); }
        const healthy = createKtx2Reader(renderer, { ...transcoder, maxWorkers: 1 });
        try {
          const message = await read(healthy, bad).then(() => '', e => e.message);
          if (message !== 'Invalid KTX2 payload') throw Error('Expected payload failure, received ' + message);
          (await read(healthy)).dispose();
        } finally { healthy.dispose(); }
        const stopped = createKtx2Reader(renderer, transcoder);
        const pending = read(stopped).catch(e => e.name);
        stopped.dispose();
        if (await pending !== 'AbortError') throw Error('Expected cancellation');
        const maxUnits = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS);
        let err = '';
        renderer.debug.onShaderError = (g, pr, v, f) => { err = (g.getProgramInfoLog(pr) || '') + ' ' + (g.getShaderInfoLog(f) || '') + ' ' + (g.getShaderInfoLog(v) || ''); };
        Object.assign(globalThis, { __ashfoxT: THREE, __ashfoxS: { GLTFLoader, MeshoptModule, CSM: class {} } });
        const load = async (js: string) => {
          const src = js
            .replace(/^import \\* as THREE from ['"]three['"];?/m, 'const THREE = globalThis.__ashfoxT;')
            .replace(/^import \\{[^}]+\\} from ['"]three\\/examples\\/jsm\\/loaders\\/GLTFLoader\\.js['"];?/m, 'const { GLTFLoader } = globalThis.__ashfoxS;')
            .replace(/^import \\* as MeshoptModule from ['"]three\\/examples\\/jsm\\/libs\\/meshopt_decoder\\.module\\.js['"];?/m, 'const { MeshoptModule } = globalThis.__ashfoxS;')
            .replace(/^import \\{ CSM \\} from ['"]three\\/examples\\/jsm\\/csm\\/CSM\\.js['"];?/m, 'const { CSM } = globalThis.__ashfoxS;');
          const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
          try {
            return await import(url);
          } finally {
            URL.revokeObjectURL(url);
          }
        };
        const mkBrick = (cx: number, cy: number, cz: number, r: number, g: number, b: number) => {
          const n = 1000, z = new Float32Array(n), shR = new Float32Array(n * 4), shG = new Float32Array(n * 4), shB = new Float32Array(n * 4);
          for (let i = 0; i < n; i += 1) { shR[i * 4] = r; shG[i * 4] = g; shB[i * 4] = b; }
          return { cx, cy, cz, opacity: z, transmittance: z, skyVisibility: new Float32Array(n).fill(1), albedo: new Float32Array(n * 3), shR, shG, shB };
        };
        const probe = async (js: string) => {
          err = '';
          const scene = new THREE.Scene();
          const t = new THREE.DataTexture(new Uint8Array(16).fill(200), 2, 2); t.needsUpdate = true;
          const env = new THREE.DataTexture(new Uint8Array(16).fill(100), 2, 2); env.mapping = THREE.EquirectangularReflectionMapping; env.needsUpdate = true;
          const mat = new THREE.MeshStandardMaterial({ userData: { ashfoxRole: 'scatter_solid' }, map: t, roughnessMap: t, metalnessMap: t, normalMap: t, emissiveMap: t, aoMap: t, envMap: env });
          const geo = new THREE.BoxGeometry(); geo.setAttribute('uv1', geo.getAttribute('uv').clone());
          const mesh = new THREE.Mesh(geo, mat); mesh.receiveShadow = true; scene.add(mesh);
          for (let i = 0; i < 3; i += 1) { const dl = new THREE.DirectionalLight(0xffffff, 1); dl.castShadow = true; scene.add(dl); }
          const pl = new THREE.PointLight(0xffffff, 1); pl.castShadow = true; scene.add(pl);
          const sl = new THREE.SpotLight(0xffffff, 1); sl.castShadow = true; scene.add(sl);
          const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 20); cam.position.z = 3;
          renderer.shadowMap.enabled = true;
          const ctrl = (await load(js)).createPhase2FrameController({ root: scene, renderer, tier: 'high' });
          ctrl.syncGi(scene);
          renderer.render(scene, cam);
          const prog = (renderer.properties.get(mat) as any).currentProgram?.program as WebGLProgram | undefined;
          let giSamplers = 0; let totalSamplers = 0; let linked = false;
          if (prog) {
            linked = Boolean(gl.getProgramParameter(prog, gl.LINK_STATUS));
            const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
            for (let i = 0; i < n; i += 1) {
              const info = gl.getActiveUniform(prog, i);
              if (!info || ![gl.SAMPLER_2D, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY, gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_3D, gl.SAMPLER_CUBE, gl.SAMPLER_CUBE_SHADOW].includes(info.type)) continue;
              totalSamplers += info.size;
              if (info.name.startsWith('uAshfoxGi')) giSamplers += info.size;
            }
          }
          ctrl.dispose(); geo.dispose(); mat.dispose(); t.dispose(); env.dispose();
          return { giSamplers, totalSamplers, linked, err };
        };
        try {
          const e = await probe(p.emptyJs);
          const a = await probe(p.activeJs);
          const mod = await load(p.activeJs);
          const scene = new THREE.Scene(); const order: string[] = [];
          const rt = mod.createAshfoxRuntime({ scene, renderer, quality: 'high', fetchFn });
          const cam = new THREE.PerspectiveCamera(50, 1, 0.25, 4000); cam.position.set(48, 30, 60); cam.lookAt(0, 10, 0); cam.updateMatrixWorld(true);
          const options = { camera: cam, transcoder, enableAtmosphere: false };
          const broken = mod.createAshfoxRuntime({ scene, renderer, fetchFn: (url, init) =>
            String(url).includes('regions/') ? Promise.resolve(new Response(null, { status: 404 })) : fetchFn(url, init) });
          await broken.loadWorld('current.json', options).then(
            () => { throw new Error('Missing spawn pack accepted'); },
            error => { if (!String(error).includes('regions/')) throw error; });
          broken.dispose();
          const compile = renderer.compile;
          renderer.compile = function (root, camera, target) {
            root.traverse(object => {
              if (object instanceof THREE.InstancedMesh && (!object.count || !object.visible))
                throw new Error('Empty instance batch compiled before first play');
            });
            return compile.call(this, root, camera, target);
          };
          let doors;
          try { doors = await rt.loadWorld('current.json', options); }
          finally { renderer.compile = compile; }
          doors.update(0, cam); doors.render(cam);
          const shells = renderer.info.programs!.filter(p => p.name === 'kiln_hall_opaque');
          if (shells.length !== 2) throw Error('Expected one shared hall program per relief mode, got ' + shells.length);
          const hall = cam.clone();
          const {pose, design: {interior}} = (await publishedHalls(fetchFn)).halls[0];
          const {rect, outward} = interior.rooms.flatMap(r => r.openings).find(o => o.kind === 'door' && o.beyond === 'exterior');
          const panel = new THREE.Vector3((rect[0]+rect[3])/32, rect[1]/16+0.5, (rect[2]+rect[5])/32)
            .add(new THREE.Vector3(...interior.origin)).applyMatrix4(pose);
          const normal = new THREE.Vector3(...outward).transformDirection(pose);
          hall.position.copy(panel).addScaledVector(normal, 1.5); hall.lookAt(panel); hall.updateMatrixWorld(true);
          await doors.streamAround(hall);
          doors.update(0, hall); doors.render(hall);
          const links = renderer.info.programs!.length;
          const hit = doors.pickBlock(panel.clone().add(normal).toArray(), normal.clone().multiplyScalar(-2).toArray());
          const closed = hit && doors.blockPart(hit.cell, 'panel');
          if (!closed || closed.state !== 0 || doors.blockPart(hit.cell, 'missing')) throw Error('Missing or ambiguous panel');
          if (!hit || hit.state !== 0 || !doors.applyEdits(doors.revision, [{ ...hit, state: 1 }]).revision) throw Error('Hall door did not open '+JSON.stringify(hit));
          const open = doors.blockPart(hit.cell, 'panel');
          if (open?.state !== 1 || open.placement !== closed.placement || open.part.joint !== 'panel') throw Error('Stale panel binding');
          hall.position.copy(panel).addScaledVector(normal, 0.5); hall.position.y += 0.5; hall.updateMatrixWorld(true);
          doors.update(1/60, hall); doors.render(hall);
          if (renderer.info.programs!.length > links) throw Error('First doorway linked a program: ' + renderer.info.programs!.slice(links).map(p => p.name));
          doors.dispose();
          const world = await rt.loadWorld('current.json', options);
          const { spatial } = world;
          const origin = [48.5, 30, 60.5];
          const motion = new CapsuleMotion(origin);
          const control = new CapsuleControl({ height: 1.75, radius: 0.25, stepHeight: 0.5, minGroundY: 0.7, gravity: 10, jumpSpeed: 4, waterDrag: 2, buoyancy: 1.5 });
          const travel = { kind: 'host', velocity: [0.6, 0, 0] };
          spatial.batch(lane => control.step(lane, lane.epoch, motion, {}, travel, 1 / 60));
          const spawnGround = () => spatial.query({ origin, probe: { kind: 'point' }, path: { kind: 'ground', travel: 100 }, limit: 1 });
          if (motion.status !== 'ok' || !(motion.actual[0] > 0) || spawnGround().status !== 'hit')
            throw new Error('Spawn must accept input on verified ground before capture');
          const entry = world.shownTiles().length;
          const epoch = spatial.epoch;
          travel.velocity = [0, -6000, 0];
          spatial.batch(lane => control.step(lane, epoch, motion, {}, travel, 1 / 60));
          const [x, y, z] = motion.position;
          if (spatial.epoch !== epoch || !motion.groundId || motion.rejected[1] >= 0 ||
              world.heightAt(x, z, y) !== y || spatial.revision.revision !== world.revision.revision)
            throw new Error('The controlled capsule must stop on the displayed floor');
          const settled = await world.streamAround(cam);
          if (settled.failed || settled.loading || settled.shown <= entry)
            throw new Error('Capture must finish the background cover');
          const gi = world.producers.voxelGi; const sun = world.producers.sunVisibility; const origProp = gi.propagate.bind(gi);
          let sunSyncs = 0; let altSync = 0;
          gi.propagate = () => { order.push('gi'); origProp(); };
          Object.defineProperty(scene.userData, '__ashfoxUnderwaterTime', { configurable: true, get: () => 0, set: () => { order.push('uw'); } });
          const origRender = renderer.render.bind(renderer); renderer.render = (s, c) => { if (s === scene) order.push('draw'); return origRender(s, c); };
          const sunMat = new THREE.ShaderMaterial({ uniforms: { uAshfoxSunVisReady: { get value() { return 0; }, set value(_v: number) { sunSyncs += 1; order.push('sun'); } } } });
          const sunMesh = new THREE.Mesh(new THREE.BoxGeometry(), sunMat); scene.add(sunMesh);
          const out = new LookPostOutput(renderer, scene, 'high'); const passes = { gtao: false, ssr: false, bloom: false, agx: false };
          out.render(cam, { producers: world.producers, passes });
          const r1: [number, number] = [gi.__props, sunSyncs]; const ord1 = order.splice(0);
          out.render(cam, { producers: world.producers, passes }); const r2: [number, number] = [gi.__props, sunSyncs];
          out.render(cam, { passes }); const implicit: [number, number] = [gi.__props, sunSyncs];
          const alt = { ...world.producers, isDisposed: () => false, syncGi() { altSync += 1; }, syncSun() { altSync += 1; } };
          out.render(cam, { producers: alt, passes }); const override: [number, number, number] = [gi.__props, sunSyncs, altSync];
          // A transparent world has no water continuation. Only the final composite reaches the canvas.
          order.length = 0;
          renderer.render = (s, c) => {
            const target = renderer.getRenderTarget();
            if (!target) order.push('canvas');
            else if (s === scene && target.textures.length === 1 && target.texture.type === THREE.HalfFloatType) order.push('linear');
            return origRender(s, c);
          };
          const available = gl.isContextLost;
          gl.isContextLost = () => true;
          const lost = world.render(cam);
          gl.isContextLost = available;
          const standalone = [lost, world.render(cam, { transparent: true }), order.splice(0)];
          renderer.render = origRender;
          const graph = new AshfoxPostGraph(renderer, 'high'); graph.render(scene, cam, { producers: world.producers, csm: {} as any, passes });
          const csm = sun.__cascades; const stale = world.producers;
          // The bricks of the shown finest tiles reach GI, and leave it with them.
          for (let i = 0; i < 200 && !gi.__uploads; i += 1) { await new Promise((res) => setTimeout(res, 10)); world.render(cam); }
          const held = gi.__uploads; await world.streamAround([4000, 50, 4000]); world.render(cam);
          if (spawnGround().status !== 'unknown') throw new Error('An evicted spawn must report unknown ground');
          const bricks: [boolean, boolean] = [held > 0, gi.__evicted.length > 0]; graph.dispose();
          world.root.visible = false;
          world.setQuality('balanced');
          const post = mod.AshfoxPostGraph.prototype, drawPost = post.render;
          const stepPost = (dt: number, move = true, cameraCut = false, frames = 1) => {
            // Advance the host clock without drawing intermediate frames. Render every assertion.
            post.render = () => {};
            try {
              for (let i = 1; i < frames; i++) {
                if (move) cam.rotateY(0.001);
                world.render(cam, { dtSeconds: dt });
              }
            } finally { post.render = drawPost; }
            if (move) cam.rotateY(0.001);
            world.update(dt, cam); world.render(cam, { cameraCut, autoExposure: true });
            return world.postStats;
          };
          for (const hz of [60, 120]) {
            const warm = stepPost(1 / hz, false);
            for (const [dt, frames, moving, shed] of [
              [1 / hz, 8, true, false], [2 / hz, 12, true, true], [1 / hz, 20, true, false],
              [2 / hz, 12, true, true], [0, 1, true, false], [1 / hz, 8, true, false],
              [2 / hz, 12, true, true], [1 / hz, 20, false, false],
              [1 / 25, 12, false, false], [1 / 25, 12, true, true], [1 / 25, 12, false, false],
            ] as const) {
              const stats = stepPost(dt, moving, false, frames);
              if (stats.tier !== 'balanced' || stats.targetAllocations !== warm.targetAllocations ||
                  stats.historyResets !== warm.historyResets || stats.taaActive === shed ||
                  stats.exposureMode !== 'auto' ||
                  (stats.passesExecuted < warm.passesExecuted) !== shed)
                throw Error('Unexpected post at ' + hz + ' Hz: ' + JSON.stringify(stats));
            }
            const cut = stepPost(1 / hz, true, true);
            if (cut.historyResets <= warm.historyResets || cut.targetAllocations !== warm.targetAllocations)
              throw Error('Cut must reject history without rebuilding');
          }
          const prior = world.postStats;
          renderer.setSize(16, 16, false);
          const resized = stepPost(1 / 60);
          world.setQuality('mobile');
          const mobile = stepPost(1 / 60);
          if (resized.width !== 16 || resized.targetAllocations <= prior.targetAllocations ||
              mobile.tier !== 'mobile' || mobile.targetAllocations <= resized.targetAllocations)
            throw Error('Resize and explicit quality must replace the layout');
          world.dispose();
          const g0 = gi.__props; const s0 = sunSyncs; out.render(cam, { producers: stale, passes });
          const disposed: [number, number, number] = [gi.__props - g0, sunSyncs - s0, (scene.userData.__ashfoxBeforeRender ?? []).length];
          const eScene = new THREE.Scene(); const eCtrl = (await load(p.emptyJs)).createPhase2FrameController({ root: eScene, renderer, tier: 'high' });
          eCtrl.syncGi(eScene); eCtrl.syncSun(renderer, eScene, {} as any);
          const empty = eCtrl.voxelGi?.__props ?? 0;
          eCtrl.dispose(); out.dispose(); rt.dispose(); renderer.render = origRender; sunMesh.geometry.dispose(); sunMat.dispose();

          // 1->0->1 invalidation on a ShaderMaterial owning its own uniform objects (zero traverse when idle).
          const cScene = new THREE.Scene();
          const ownedMat = new THREE.ShaderMaterial({ uniforms: { uAshfoxGiPacked: { value: null }, uAshfoxGiReady: { value: 0 } } });
          const ownedMesh = new THREE.Mesh(new THREE.BoxGeometry(), ownedMat); cScene.add(ownedMesh);
          const cCtrl = mod.createPhase2FrameController({ root: cScene, renderer, tier: 'high' });
          const cGi = cCtrl.voxelGi; let trav = 0; const origTrav = cScene.traverse.bind(cScene);
          cScene.traverse = (fn: any) => { trav += 1; origTrav(fn); };
          cCtrl.syncGi(cScene); const t1 = ownedMat.uniforms.uAshfoxGiPacked.value;
          const s1 = [ownedMat.uniforms.uAshfoxGiReady.value, t1 !== null, cGi.__props] as const;
          cGi.__setBricks(0); cCtrl.syncGi(cScene); const trav0 = trav; cCtrl.syncGi(cScene);
          const s0b = [ownedMat.uniforms.uAshfoxGiPacked.value === null, ownedMat.uniforms.uAshfoxGiReady.value, trav - trav0] as const;
          cGi.__setBricks(1); cCtrl.syncGi(cScene);
          const s101: [number, boolean, number, boolean, number, number, boolean, number] = [s1[0], s1[1], s1[2], s0b[0], s0b[1], s0b[2], ownedMat.uniforms.uAshfoxGiPacked.value !== null && ownedMat.uniforms.uAshfoxGiReady.value === 1, cGi.__props];
          cCtrl.dispose(); cCtrl.dispose(); ownedMesh.geometry.dispose(); ownedMat.dispose();

          // Tier transition rows: fresh mobile, fresh mobile->high, high->mobile->high.
          const tScene = new THREE.Scene();
          const tMat = new THREE.ShaderMaterial({ uniforms: { uAshfoxGiPacked: { value: null }, uAshfoxGiReady: { value: 0 } } });
          tScene.add(new THREE.Mesh(new THREE.BoxGeometry(), tMat));
          const mCtrl = mod.createPhase2FrameController({ root: tScene, renderer, tier: 'mobile' });
          mCtrl.syncGi(tScene); const mHas = Boolean(mCtrl.voxelGi); const mR = mCtrl.giUniforms.uAshfoxGiReady.value;
          mCtrl.setTier('high'); mCtrl.syncGi(tScene); const mhGi = mCtrl.voxelGi;
          const mhOk = Boolean(mhGi) && tMat.uniforms.uAshfoxGiReady.value === 1; const mhP = mhGi.__props;
          mCtrl.dispose();
          const hScene = new THREE.Scene();
          const hMat = new THREE.ShaderMaterial({ uniforms: { uAshfoxGiPacked: { value: null }, uAshfoxGiReady: { value: 0 } } });
          hScene.add(new THREE.Mesh(new THREE.BoxGeometry(), hMat));
          const hCtrl = mod.createPhase2FrameController({ root: hScene, renderer, tier: 'high' });
          hCtrl.syncGi(hScene); const hOld = hCtrl.voxelGi;
          hCtrl.setTier('mobile'); hCtrl.syncGi(hScene);
          const hmOff = !hCtrl.voxelGi && hMat.uniforms.uAshfoxGiReady.value === 0 && hMat.uniforms.uAshfoxGiPacked.value === null;
          const hmDisp = hOld.__disposed; const hmP = hOld.__props;
          hCtrl.setTier('high'); hCtrl.syncGi(hScene); const hNew = hCtrl.voxelGi;
          const hmhOk = hNew !== hOld && hNew.__tier === 'high' && hMat.uniforms.uAshfoxGiReady.value === 1;
          hCtrl.dispose(); hCtrl.dispose();
          const tiers: [boolean, number, boolean, number, boolean, number, number, boolean, number, number] = [mHas, mR, mhOk, mhP, hmOff, hmDisp, hmP, hmhOk, hNew.__props, hNew.__disposed];

          // Real streamer events: mount before attach, replacement (2 vertical bricks), stale completion, unload, two roots.
          const sScene = new THREE.Scene(); const resident = new Map<string, any>();
          const sCtrl = (await load(p.noneJs)).createPhase2FrameController({ root: sScene, renderer, tier: 'high', getResidentChunks: () => [...resident.values()] });
          const commit = (cx: number) => {
            const meta = { cx, cz: 0, boundsMin: [cx * 8, 0, 0], boundsMax: [cx * 8 + 8, 16, 8] };
            const chunk = { ...meta, key: cx + '_0', meta, root: sScene, worldMatrix: new THREE.Matrix4(), readBytes: async () => undefined };
            resident.set(chunk.key, chunk); sCtrl.onChunkCommit(chunk);
          };
          const unload = (cx: number) => { resident.delete(cx + '_0'); sCtrl.onChunkUnload(cx + '_0'); };
          commit(0); commit(1);
          const beforeAttach = sCtrl.voxelGi;
          let resolveStale: ((v: any) => void) | null = null; let defer = false;
          const late = mod.createThreeVoxelGiPass(renderer, 'high'); late.__setBricks(0);
          late.decodeChunk = (inp: any) => {
            if (defer && inp.cx === 0 && inp.cz === 0) return new Promise((res) => { resolveStale = res; });
            return Promise.resolve(inp.cx === 0 ? { bricks: [mkBrick(0, 0, 0, 1, 0, 0), mkBrick(0, 1, 0, 0, 0, 1)] } : { bricks: [mkBrick(-1, 0, -1, 0, 1, 0)] });
          };
          sCtrl.registerVoxelGi(late);
          sCtrl.syncGi(sScene); await Promise.resolve(); await Promise.resolve();
          sCtrl.syncGi(sScene);
          const upReplay = late.__uploads;
          unload(0);
          const evVert = late.__evicted.includes('0:0:0') && late.__evicted.includes('0:1:0');
          defer = true; commit(0); unload(0);
          resolveStale?.({ bricks: [mkBrick(0, 0, 0, 1, 1, 1)] }); await Promise.resolve(); await Promise.resolve();
          sCtrl.syncGi(sScene);
          const staleIgnored = late.activeBrickCount() === 1;
          const second = mod.createPhase2FrameController({ root: new THREE.Scene(), renderer, tier: 'high' });
          const twoRoots = second.voxelGi !== late;
          second.dispose();
          const rootKept = sCtrl.voxelGi === late;
          const origUp = late.uploadBrick;
          late.uploadBrick = (b: any) => (late.activeBrickCount() >= 2 ? -1 : origUp(b));
          late.uploadBrick(mkBrick(3, 0, 3, 1, 1, 0));
          const other = mod.createThreeVoxelGiPass(renderer, 'high'); other.__setBricks(0);
          other.uploadBrick(mkBrick(2, 0, 2, 0, 0, 1));
          const ev0 = late.__evicted.length;
          sCtrl.registerVoxelGi(other);
          const evAtoB = late.__evicted.slice(ev0);
          unload(1);
          sCtrl.registerVoxelGi(late);
          late.decodeChunk = async () => ({ bricks: [mkBrick(0, 0, 2, 0, 1, 1)] });
          commit(0); await sCtrl.whenGiSettled(sScene);
          const k0 = sCtrl.giUniforms.uAshfoxGiBrickKeys.value[0];
          const abaOk = [sCtrl.giUniforms.uAshfoxGiReady.value, sCtrl.giUniforms.uAshfoxGiOrigin.value.w, Boolean(sCtrl.giUniforms.uAshfoxGiPacked.value), k0.x === 0 && k0.y === 0 && k0.z === 2 && k0.w >= 0, late.activeBrickCount(), late.__disposed];
          sCtrl.setTier('mobile');
          const mobOk = [sCtrl.giUniforms.uAshfoxGiReady.value, sCtrl.giUniforms.uAshfoxGiOrigin.value.w, late.activeBrickCount(), late.__evicted.filter((k: string) => k === '0:0:2').length];
          sCtrl.setTier('high'); await sCtrl.whenGiSettled(sScene);
          sCtrl.dispose(); sCtrl.dispose();
          const resetOk = [evAtoB, abaOk, mobOk, late.__evicted.filter((k: string) => k === '0:0:2').length, late.activeBrickCount(), late.__disposed, other.__disposed, other.__evicted.length, other.activeBrickCount(), other.uploadBrick(mkBrick(4, 0, 4, 0, 1, 0)) >= 0];
          other.dispose(); late.dispose();

          // World-space WebGL2 sampling: fixed receiver across camera motion, distinct bricks, negative coords, neutral outside, clean=0 props.
          renderer.toneMapping = THREE.NoToneMapping;
          const gScene = new THREE.Scene(); const gCtrl = mod.createPhase2FrameController({ root: gScene, renderer, tier: 'high' });
          const gGi = gCtrl.voxelGi; gGi.__setBricks(0);
          gGi.decodeChunk = async (inp: any) => ({ bricks: [inp.cx === 0 ? mkBrick(0, 0, 0, 1, 0, 0) : mkBrick(-1, 0, -1, 0, 1, 0)] });
          gCtrl.onChunkCommit({ key: '0_0', cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], root: gScene, meta: { cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8] }, worldMatrix: new THREE.Matrix4(), readBytes: async () => undefined });
          gCtrl.onChunkCommit({ key: '-1_-1', cx: -1, cz: -1, boundsMin: [-8, 0, -8], boundsMax: [0, 8, 0], root: gScene, meta: { cx: -1, cz: -1, boundsMin: [-8, 0, -8], boundsMax: [0, 8, 0] }, worldMatrix: new THREE.Matrix4(), readBytes: async () => undefined });
          await Promise.resolve(); await Promise.resolve();
          const rm = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
          const rGeo = new THREE.PlaneGeometry(4, 4); const recv = new THREE.Mesh(rGeo, rm); gScene.add(recv);
          const gCam = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
          const readPx = (x: number, y: number, z: number, cx: number, cy: number, cz: number) => {
            recv.position.set(x, y, z); gCam.position.set(cx, cy, cz); gCam.lookAt(x, y, z); gCam.updateMatrixWorld(true);
            gCtrl.syncGi(gScene); origRender(gScene, gCam);
            const buf = new Uint8Array(4); gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf); return [buf[0]!, buf[1]!, buf[2]!];
          };
          const pA1 = readPx(2, 2, 2, 2, 2, 5); const pProps1 = gGi.__props;
          const pA2 = readPx(2, 2, 2, 4, 3, 5); const pNeg = readPx(-2, 2, -2, -2, 2, 1); const pOut = readPx(40, 2, 40, 40, 2, 43);
          const cleanDelta = gGi.__props - pProps1;
          const sameAcrossCam = pA1[0] === pA2[0] && pA1[1] === pA2[1] && pA1[2] === pA2[2] && pA1[0] > pA1[1];
          const distinctBricks = pNeg[1] > pNeg[0] && pA1[0] > pNeg[0];
          const outsideNeutral = pOut[0] < pA1[0] && pOut[1] < pNeg[1];
          gCtrl.dispose(); rGeo.dispose(); rm.dispose();

          // Emitted SDK leaf-block vertex, fragment, and depth shader hook compile check.
          err = '';
          const lScene = new THREE.Scene();
          const lDir = new THREE.DirectionalLight(0xffffff, 1); lDir.castShadow = true; lScene.add(lDir);
          const lMat = new THREE.MeshStandardMaterial({ alphaTest: 0.5, userData: { ashfoxRole: 'leaf_block' } });
          lMat.userData.ashfoxFlora = { windSway: true, swayAmplitude: 0.1 };
          const lGeo = new THREE.BoxGeometry(); lGeo.setAttribute('uv1', lGeo.getAttribute('uv').clone());
          const lMesh = new THREE.Mesh(lGeo, lMat); lMesh.castShadow = true; lScene.add(lMesh);
          (await load(p.noneJs)).bindChunkFloraMeshes(lMesh, { value: 0 }, new Map(), undefined, { windSpeed: 1, sunColor: { value: new THREE.Color(1, 0.6, 0.25) }, alphaToCoverage: true });
          const lCam = new THREE.PerspectiveCamera(50, 1, 0.1, 20); lCam.position.z = 3;
          origRender(lScene, lCam);
          const lSh = { vertexShader: 'void main(){#include <begin_vertex>}', fragmentShader: 'void main(){#include <lights_fragment_end>}', uniforms: {} };
          (lMesh.material as THREE.Material).onBeforeCompile(lSh as unknown as THREE.WebGLProgramParametersWithUniforms, renderer);
          const leafOk = err === '' && gl.getError() === 0 && Boolean(lMesh.customDepthMaterial) && lSh.vertexShader.includes('ashfoxLeafBlockDisp');
          lMesh.customDepthMaterial?.dispose(); lGeo.dispose(); (lMesh.material as THREE.Material).dispose(); lMat.dispose();

          // Real WebGL2 AgX LookPostOutput film-grade traversal rows (direct, nested, hidden, reparent, update, remove, override).
          const fgSc = new THREE.Scene(), fgCam = new THREE.PerspectiveCamera(50, 1, 0.1, 20); fgCam.position.z = 3;
          const fgGeo = new THREE.PlaneGeometry(4, 4), fgMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.9, 0.35, 0.05), roughness: 1 });
          const fgMeta = new THREE.Group(), fgGrp = new THREE.Group(), fgOut = new LookPostOutput(renderer, fgSc, 'high'), fgBuf = new Uint8Array(4);
          const fgLight = new THREE.DirectionalLight(0xffffff, 2); fgLight.position.set(0, 0, 4);
          fgSc.add(fgLight, new THREE.Mesh(fgGeo, fgMat));
          const fgRead = (filmGrade?: { saturation: number }) => {
            fgOut.render(fgCam, { cameraCut: true, taa: false, passes: { gtao: false, ssr: false, bloom: false, agx: true }, ...(filmGrade ? { filmGrade } : {}) });
            gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, fgBuf);
            return [fgBuf[0], fgBuf[1], fgBuf[2]].join(',');
          };
          const fgSat = (s: number) => { fgMeta.userData.worldMeta = { atmosphere: { grade: { saturation: s } } }; };
          const fgRows = [
            () => fgSc.add(fgMeta),
            () => fgSat(0.2),
            () => { fgGrp.add(fgMeta); fgSc.add(fgGrp); },
            () => { fgGrp.visible = false; },
            () => { fgGrp.visible = true; fgSc.add(fgMeta); },
            () => fgSat(0.0),
            () => { delete fgMeta.userData.worldMeta; },
            () => fgSat(0.2),
          ].map((fn, i) => { fn(); return fgRead(i === 7 ? { saturation: 0.8 } : undefined); });
          const fg = { rows: fgRows, exp: [0.0, 0.2, 0.8].map((s) => fgRead({ saturation: s })), metaClean: fgGrp.userData.worldMeta === undefined, glErr: gl.getError() };
          fgOut.dispose(); fgGeo.dispose(); fgMat.dispose();

          return {
            maxUnits, emptySamplers: e.giSamplers, activeSamplers: a.giSamplers, totalSamplers: a.totalSamplers, linked: a.linked, err: a.err,
            bricks,
            once: { order: ord1, r1, r2, implicit, override, standalone, csm, empty, disposed },
            lifecycle: { s101, tiers, stream: [upReplay, beforeAttach === undefined, evVert, staleIgnored, twoRoots, rootKept], resetOk, sample: [sameAcrossCam, distinctBricks, outsideNeutral, cleanDelta] },
            leafOk,
            fg,
          };
        } finally { delete (globalThis as Record<string, unknown>).__ashfoxT; delete (globalThis as Record<string, unknown>).__ashfoxS; renderer.dispose(); renderer.forceContextLoss(); }
      }`,
      {
        activeJs: giActiveJs,
        emptyJs: giEmptyJs,
        noneJs: giNoneJs,
        fixture: await regionalFixture(),
      },
    );
    assert.ok(
      giRes.emptySamplers === 0 &&
        giRes.linked &&
        giRes.activeSamplers <= 1 &&
        giRes.totalSamplers <= 16,
      `GI samplers exceed budget: ${JSON.stringify(giRes)}`,
    );
    assert.deepEqual(giRes.bricks, [true, true], 'tile bricks reach GI and leave it');
    assert.deepEqual(giRes.once, {
      // With water in view: its snapshot, its depth, what lies behind it, then the frame.
      order: ['uw', 'gi', 'sun', 'draw', 'draw', 'draw', 'draw'],
      r1: [1, 1],
      // The bricks of the view take two frames to upload: each solves once, a settled one not at all.
      r2: [2, 2],
      implicit: [2, 3],
      override: [2, 3, 2],
      standalone: [false, true, ['uw', 'sun', 'linear', 'canvas']],
      csm: 1,
      empty: 0,
      disposed: [0, 0, 0],
    });
    assert.deepEqual(giRes.lifecycle, {
      s101: [1, true, 1, true, 0, 0, true, 2],
      tiers: [false, 0, true, 1, true, 1, 1, true, 1, 1],
      stream: [3, true, true, true, true, true],
      resetOk: [['-1:0:-1'], [1, 1, true, true, 2, 0], [0, 0, 1, 1], 2, 1, 0, 0, 0, 1, true],
      sample: [true, true, true, 0],
    });
    assert.equal(giRes.leafOk, true, 'emitted leaf-block shader hooks must compile and inject');
    const [fgUn, fgDir, fgNest, fgHid, fgRep, fgUpd, fgRem, fgOvr] = giRes.fg.rows;
    const [fgE0, fgE2, fgE8] = giRes.fg.exp;
    assert.deepEqual(
      [fgDir, fgNest, fgHid, fgRep, fgUpd, fgRem, fgOvr, giRes.fg.metaClean, giRes.fg.glErr],
      [fgE2, fgE2, fgUn, fgE2, fgE0, fgUn, fgE8, true, 0],
    );
    assert.ok(
      fgDir !== fgUn && fgUpd !== fgDir && fgOvr !== fgDir && fgRem === fgUn,
      'film grade applies and resets to neutral',
    );
    assert.equal(compiled.glErr, 0);
    assert.equal(compiled.threwBadDepth, true);
    assert.ok(Math.abs(wRows![0]![0]!) > 0.1, 'water motion uses independent waveTime');
    const prettierCfg = require(
      path.resolve(__dirname, '../../../../scripts/config/prettier.config.js'),
    ) as prettier.Options;
    const unformatted: string[] = [];
    for (const [label, code] of producerSubsets) {
      const ok = await prettier.check(code, {
        ...prettierCfg,
        filepath: path.join(
          __dirname,
          '../../../library/sdk/three/core/temporalCamera/producers.ts',
        ),
      });
      if (!ok) unformatted.push(label);
    }
    assert.deepEqual(unformatted, [], 'producers.ts subsets must be prettier-clean');
    const loadEsm = async (src: string) => {
      const tf = (sub: string) =>
        JSON.stringify(pathToFileURL(path.resolve('node_modules/three', sub)).href);
      const js = ts
        .transpileModule(src, { compilerOptions: { module: 99, target: 9, esModuleInterop: true } })
        .outputText.replace(/'three\/examples\/jsm\/([^']+)'/g, (_, s: string) =>
          tf(`examples/jsm/${s}`),
        )
        .replace("'three'", tf('build/three.module.js'));
      return import(
        `data:text/javascript;base64,${Buffer.from(resolveSimulationModule(js)).toString('base64')}`
      );
    };
    const [outEmpty, outSun, outAll] = nodeEsmOuts;
    const ctrlArgs = { root: new THREE.Group(), renderer: {}, tier: 'high' };
    let p = (await loadEsm(outEmpty)).createPhase2FrameController(ctrlArgs);
    assert.ok(
      !outEmpty.includes('ashfoxP2Shader_') &&
        !p.ids.length &&
        !p.voxelGi &&
        !p.sunVisibility &&
        !p.depthSurface,
    );
    p.dispose();
    const markers = ['/*sv_v*/', '/*sv_c*/', '/*sv_s*/', '/*sv_u*/'];
    for (const m of markers) assert.equal(outSun.split(m).length - 1, 1);
    p = (await loadEsm(outSun)).createPhase2FrameController(ctrlArgs);
    assert.deepEqual([p.ids, p.sunVisibility?.shaders], [['sunVisibility'], markers]);
    p.dispose();
    p = (await loadEsm(outAll)).createPhase2FrameController(ctrlArgs);
    const gi = p.voxelGi!;
    assert.deepEqual(p.ids, ['voxelGi', 'sunVisibility', 'depthSurface']);
    assert.ok(!outAll.includes('ashfoxP2Shader_') && gi && p.sunVisibility && p.depthSurface);
    p.dispose();
    p.dispose();
    assert.equal(p.voxelGi, undefined);
    assert.equal(gi.__disposed, 1);
    console.log('sdkparity: cross-engine parity & real WebGL2 POM/flora/post verified');
  })(),
);
