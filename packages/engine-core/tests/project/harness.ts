import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  compileDirectoryWorkspace,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  openAssetProject,
  rasterizeTexture,
  type AssetProject,
  type GameSoundVariant,
} from '../../src';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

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
    libraries: [{ name: 'std' }],
    format: 'ashfox-workspace',
    version: 1,
    name: options.name,
    packages: [
      {
        name: options.packageName ?? 'app',
        root: options.root ?? 'assets',
        manifest: {
          format: 'ashfox-package' as const,
          version: 1 as const,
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
