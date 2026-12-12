import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  joinPackagePath,
  waitForMeshoptEncoder,
  worldNpcFile,
  type WorldProduct,
} from '@ashfox/engine-core';
import { compileWorldLifeModels } from '@ashfox/asset-build';
import {
  resolveWorldObservationLook,
  type WorldObservationPayload,
} from '@ashfox/render-core/observation/contract';
import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../../src/observe/chrome';
import { prepare, prepareObservation, sealObservation } from '../../../src/observe/prepare';
import { resolveValidatedPreviewView } from '../../../src/observe/viewValidation';
import { startWorldAssetServer } from '../../../src/observe/worldServer';
import { resolveWorldViewCamera } from '../../../src/observe/worldView';
import { startPreparedWorldAssetServer } from '../../../src/observe/worldAssets';

const { SDK_TEXT_LOADERS } = require('../../../../../scripts/shared/sdkLibrary') as {
  readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
};

/** One camera of a world capture; `stage` and `fovDeg` default as in the CLI renderer. */
export interface WorldShot extends Omit<WorldObservationPayload, 'manifestUrl' | 'structures'> {
  readonly width: number;
  readonly height: number;
  /** Test-only control frame hides world life while preserving the scene and camera. */
  readonly withoutLife?: boolean;
}

type Prepared = ReturnType<typeof prepare>;

/** The camera `ashfox render <world> --view <name>` resolves for a declared perspective view. */
export const declaredWorldShot = (
  prepared: Pick<Prepared, 'declarations'>,
  name: string,
): WorldShot => {
  const spec = prepared.declarations.previews.find((preview) => preview.name === name);
  assert.ok(spec?.position && spec.target, `${name} must declare position and target`);
  assert.ok(spec.width && spec.height, `${name} must declare width and height`);
  return {
    camPos: spec.position,
    lookAt: spec.target,
    ...(spec.resolvedCamera ? { fovDeg: spec.resolvedCamera.fov } : {}),
    ...(spec.stage && spec.stage !== 'final' ? { stage: spec.stage } : {}),
    look: resolveWorldObservationLook(spec),
    width: spec.width,
    height: spec.height,
  };
};

/** Bundles the world capture harness against the canonical WorldObservationRenderer seam. */
export const bundleWorldRender = async (): Promise<string> => {
  const result = await build({
    entryPoints: [path.join(__dirname, 'worldharness.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'WorldTextureTest',
    loader: SDK_TEXT_LOADERS,
    write: false,
  });
  return result.outputFiles[0]!.text;
};

/**
 * The one concurrency budget of a world capture group, from os.availableParallelism(). The
 * main thread compiles the world and its GLB bundle beside at most three structure workers,
 * and each shot browser keeps two CPUs for SwiftShader.
 */
const CAPTURE_CPUS = os.availableParallelism();
const STRUCTURE_WORKERS = Math.max(1, Math.min(3, CAPTURE_CPUS - 1));
const SHOT_BROWSERS = Math.max(1, Math.floor(CAPTURE_CPUS / 2));

type Snapshot = ReturnType<typeof sealObservation>;

/**
 * Compiles every structure the world imports, dealt round-robin over worker threads, so
 * they build while the main thread compiles the world itself. A world can place only the
 * structures it imports.
 */
const compileImportedStructures = (
  workers: readonly Worker[],
  sourcePath: string,
  snapshot: Snapshot,
): Promise<ReadonlyMap<string, Uint8Array>> =>
  Promise.all(
    workers.map(
      (worker, share) =>
        new Promise<[string, Uint8Array][]>((resolve, reject) => {
          worker.once('error', reject);
          worker.once('message', (reply: { ok: boolean; glbs?: []; error?: string }) =>
            reply.ok ? resolve(reply.glbs!) : reject(new Error(reply.error)),
          );
          worker.postMessage({
            sourcePath,
            files: snapshot.files,
            workspace: snapshot.config,
            share,
            shares: workers.length,
          });
        }),
    ),
  ).then((parts) => new Map(parts.flat()));

/** Assert the compiled resident list and each canonical BAT sidecar agree before serving. */
const verifyNpcSidecars = (
  world: WorldProduct,
  npcs: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): void => {
  const life = world.worldState.life;
  const archetypes = [...new Set(life?.residents.map((resident) => resident.archetype))].sort();
  assert.deepEqual(archetypes, life?.archetypes ?? []);
  const paths = new Set(npcs.filter((npc) => npc.bytes.length > 0).map((npc) => npc.path));
  for (const archetype of archetypes) {
    for (const kind of ['glb', 'bat', 'batMeta'] as const) {
      const file = worldNpcFile(archetype, kind);
      assert.ok(paths.has(file), `Missing compiled resident BAT sidecar ${file}`);
    }
  }
};

/** Every placed structure must compile; unused imports need not be served. */
const placedStructureGlbs = (
  world: WorldProduct,
  compiled: ReadonlyMap<string, Uint8Array>,
): ReadonlyMap<string, Uint8Array> => {
  const placed = [
    ...new Set(world.settlements.flatMap((s) => s.placements.map((p) => p.structure))),
  ].sort();
  const glbs = new Map<string, Uint8Array>();
  for (const id of placed) {
    const bytes = compiled.get(id);
    assert.ok(bytes, `placed structure ${id} must compile`);
    glbs.set(id, bytes);
  }
  return glbs;
};

export const auditLifeShadow = async (
  browser: Pick<ChromeRenderer, 'evaluate'>,
  manifestUrl: string,
): Promise<void> => {
  await browser.evaluate(`WorldTextureTest.auditLifeShadow(${JSON.stringify(manifestUrl)})`);
};

/** Renders one shot in a started browser against the shared world and structure servers. */
export const renderShot = async (
  browser: Pick<ChromeRenderer, 'evaluate'>,
  { width, height, withoutLife = false, ...view }: WorldShot,
  servers: { readonly manifestUrl: string; readonly structures: Record<string, string> },
  lifeShadow: boolean,
  atlasAudit = false,
): Promise<Buffer> => {
  if (lifeShadow) await auditLifeShadow(browser, servers.manifestUrl);
  const payload: WorldObservationPayload = { ...view, ...servers };
  const frame = (await browser.evaluate(
    `WorldTextureTest.renderWorldObservation(${JSON.stringify(payload)}, ${width}, ${height}, ${withoutLife}, ${atlasAudit})`,
  )) as { readonly data?: unknown };
  assert.ok(typeof frame?.data === 'string', 'world render must return PNG data');
  return Buffer.from(frame.data, 'base64');
};

/** Starts one browser and serves one shared chunk bundle for a small named-view fixture. */
export const startWorldCapture = async (file: string, views: readonly [string, ...string[]]) => {
  const observer = await bundleWorldRender();
  const prepared = await prepareObservation(sealObservation({ file }), { previewViews: views });
  assert.ok(prepared.worldView, 'fixture must prepare a world');
  const { world, bundles, sourcePath, workspace } = prepared.worldView;
  const bundle = bundles.get(views[0]);
  assert.ok(
    bundle && views.every((name) => bundles.get(name) === bundle),
    'views share one bundle',
  );
  const browser = new ChromeRenderer();
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  try {
    const structures = new Set<string>();
    const server = await browser.worldAssets(bundle, structures, () =>
      startWorldAssetServer(
        world,
        bundle,
        { sourcePath, files: prepared.files, workspace },
        structures,
      ),
    );
    globals.ASHFOX_OBSERVER_BUNDLE = observer;
    await browser.start();
    return {
      browser,
      assets: { manifestUrl: server.manifestUrl, structures: server.structures },
      shot: (name: string): WorldShot => {
        const { view, gif } = resolveValidatedPreviewView(
          prepared.kind,
          prepared.declarations,
          name,
          false,
        );
        assert.ok(!gif && view.camera === 'perspective', 'expected a perspective still');
        const { camPos, lookAt, fovDeg } = resolveWorldViewCamera(world, view);
        return {
          camPos,
          lookAt,
          fovDeg,
          ...(view.stage !== 'final' ? { stage: view.stage } : {}),
          look: resolveWorldObservationLook(view),
          transparent: view.background === 'transparent',
          width: view.width,
          height: view.height,
        };
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
  }
};

/** Shots share the compile, but each lane owns its browser until every lane settles. */
const renderPlannedShots = async (
  planned: readonly WorldShot[],
  servers: Parameters<typeof renderShot>[2],
  browsers: ChromeRenderer[],
  auditLife: boolean,
  atlasAudit: boolean,
): Promise<Buffer[]> => {
  const frames: Buffer[] = new Array(planned.length);
  // Render the resident and its hidden-life control on one loaded world. A second
  // browser would reload the same GLBs and recompile the same shaders for one frame.
  const lanes = planned.some((shot) => shot.withoutLife)
    ? 1
    : Math.min(SHOT_BROWSERS, planned.length);
  const settled = await Promise.allSettled(
    Array.from({ length: lanes }, async (_, lane) => {
      const browser = new ChromeRenderer();
      browsers.push(browser);
      await browser.start();
      for (let i = lane; i < planned.length; i += lanes) {
        frames[i] = await renderShot(
          browser,
          planned[i]!,
          servers,
          i === 0 && auditLife,
          atlasAudit,
        );
      }
    }),
  );
  const failure = settled.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return frames;
};

/**
 * Compiles a world once and renders every shot from that one build, concurrently in up to
 * SHOT_BROWSERS browsers. `atlasAudit` runs the Thornhold atlas audit on each frame;
 * `lifeShadow` audits resident shadows first. Returns each frame's PNG bytes.
 */
export const captureWorldFrames = async (
  file: string,
  shots: (prepared: Prepared) => readonly WorldShot[],
  options: { readonly atlasAudit?: boolean; readonly lifeShadow?: boolean } = {},
): Promise<Buffer[]> => {
  const workers = Array.from(
    { length: STRUCTURE_WORKERS },
    () => new Worker(path.join(__dirname, 'structureworker.js')),
  );
  const bundled = bundleWorldRender();
  bundled.catch(() => undefined);
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  const browsers: ChromeRenderer[] = [];
  const closers: (() => Promise<void>)[] = [];
  try {
    // The world compile builds its GLB bundle, so meshopt must be ready before it starts.
    await waitForMeshoptEncoder();
    const snapshot = sealObservation({ file });
    // A narrowed workspace keeps module-only packages too; the world is its one entry.
    const [sourcePath, ...extra] = snapshot.config.packages.flatMap((pkg) =>
      pkg.manifest.entries.map((entry) => joinPackagePath(pkg.root, entry.path)),
    );
    assert.ok(sourcePath && extra.length === 0, `expected one world entry in ${file}`);
    const structures = compileImportedStructures(workers, sourcePath, snapshot);
    structures.catch(() => undefined);
    const prepared = prepare(snapshot);
    assert.equal(prepared.product?.kind, 'world');
    assert.equal(prepared.product.sourcePath, sourcePath);
    const { world, bundle } = prepared.product;
    const npcs = await compileWorldLifeModels(world, {
      sourcePath,
      files: snapshot.files,
      workspace: snapshot.config,
    });
    verifyNpcSidecars(world, npcs);
    const served = await startPreparedWorldAssetServer(
      bundle,
      placedStructureGlbs(world, await structures),
      npcs,
    );
    closers.push(served.close);
    globals.ASHFOX_OBSERVER_BUNDLE = await bundled;
    const servers = { manifestUrl: served.manifestUrl, structures: served.structures };
    return await renderPlannedShots(
      shots(prepared),
      servers,
      browsers,
      options.lifeShadow === true,
      options.atlasAudit === true,
    );
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await Promise.all(browsers.map((browser) => browser.close()));
    for (const close of closers) await close();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};
