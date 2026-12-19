import { monitor } from './graphics';
import type { renderWorldObservation } from '../../../../../packages/render-core/tests/integration/support/worldharness';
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
import { standardFloraAssetPaths } from '@ashfox/engine-core/exports/nonWorld';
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
import { resolveWorldViewCamera, worldIntent } from '../../../src/observe/worldView';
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
  readonly withoutRain?: boolean;
}

type Prepared = ReturnType<typeof prepare>;
export type SharedViews = readonly [string, ...string[]];

/** The camera `ashfox render <world> --view <name>` resolves for a declared perspective view. */
export const declaredWorldShot = (
  prepared: Pick<Prepared, 'declarations' | 'product' | 'worldView'> & {
    readonly world?: WorldProduct;
  },
  name: string,
): WorldShot => {
  const spec = prepared.declarations.previews.find((preview) => preview.name === name);
  assert.ok(spec?.position && spec.target, `${name} must declare position and target`);
  assert.ok(spec.width && spec.height, `${name} must declare width and height`);
  return {
    camPos: spec.position,
    lookAt: spec.target,
    ...worldIntent({
      ...spec,
      resolvedLook:
        spec.resolvedLook ??
        prepared.world?.look ??
        prepared.worldView?.world.look ??
        (prepared.product?.kind === 'world' ? prepared.product.world.look : undefined),
    }),
    ...(spec.stage && spec.stage !== 'final' ? { stage: spec.stage } : {}),
    look: resolveWorldObservationLook(spec),
    width: spec.width,
    height: spec.height,
  };
};

/** Bundles a browser observation script against SDK text loaders. */
export const bundleObserver = async (
  entryPoint: string,
  globalName: string,
  define?: Record<string, string>,
): Promise<string> =>
  (
    await build({
      entryPoints: [entryPoint],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      globalName,
      loader: SDK_TEXT_LOADERS,
      ...(define ? { define } : {}),
      write: false,
    })
  ).outputFiles[0]!.text;

/** Runs `fn` with a fresh ChromeRenderer and restores `ASHFOX_OBSERVER_BUNDLE` afterwards. */
export const withObserverBundle = async <T>(
  bundleText: string,
  run: (browser: ChromeRenderer) => Promise<T>,
  setup?: (browser: ChromeRenderer) => Promise<void>,
): Promise<T> => {
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const prev = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  try {
    if (setup) await setup(browser);
    globals.ASHFOX_OBSERVER_BUNDLE = bundleText;
    await browser.start();
    return await run(browser);
  } finally {
    if (prev === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = prev;
    await browser.close();
  }
};

/** Bundles the world capture harness against the canonical WorldObservationRenderer seam. */
export const bundleWorldRender = (): Promise<string> => {
  const sdkLibrary = (globalThis as { ASHFOX_SDK_LIBRARY?: Readonly<Record<string, string>> })
    .ASHFOX_SDK_LIBRARY;
  const flora =
    sdkLibrary &&
    Object.fromEntries(standardFloraAssetPaths().map((key) => [key, sdkLibrary[key]]));
  return bundleObserver(
    require.resolve('../../../../../packages/render-core/tests/integration/support/worldharness'),
    'WorldTextureTest',
    flora ? { ASHFOX_SDK_LIBRARY: JSON.stringify(flora) } : undefined,
  );
};

// Reserve one CPU for the world compile while workers build imported structures.
const STRUCTURE_WORKERS = Math.max(1, Math.min(3, os.availableParallelism() - 1));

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
  const archetypes = [...new Set(life?.residents.map((resident) => resident.model))].sort();
  assert.deepEqual(archetypes, life?.residentModels ?? []);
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
  { width, height, withoutLife = false, withoutRain = false, ...view }: WorldShot,
  servers: { readonly manifestUrl: string; readonly structures: Record<string, string> },
  lifeShadow: boolean,
  atlasAudit = false,
): Promise<Buffer> => {
  if (lifeShadow) await auditLifeShadow(browser, servers.manifestUrl);
  const payload: WorldObservationPayload = { ...view, ...servers };
  const frame = (await browser.evaluate(
    `WorldTextureTest.renderWorldObservation(${JSON.stringify(payload)}, ${width}, ${height}, ${withoutLife}, ${atlasAudit}, ${withoutRain})`,
  )) as Awaited<ReturnType<typeof renderWorldObservation>>;
  assert.ok(typeof frame?.data === 'string', 'world render must return PNG data');
  assert.equal(frame.quality, view.look.quality);
  return Buffer.from(frame.data, 'base64');
};

const prepareSharedViews = async (snapshot: Snapshot, views: SharedViews) => {
  const prepared = await prepareObservation(snapshot, { previewViews: views });
  assert.ok(prepared.worldView, 'fixture must prepare a world');
  const { world, bundles, sourcePath, workspace } = prepared.worldView;
  const bundle = bundles.get(views[0]);
  assert.ok(
    bundle && views.every((name) => bundles.get(name) === bundle),
    'views share one bundle',
  );
  return { prepared, world, bundle, sourcePath, workspace };
};

/** Starts one browser and serves one shared chunk bundle for a small named-view fixture. */
export const startWorldCapture = async (file: string, views: SharedViews) => {
  const observer = await bundleWorldRender();
  const { prepared, world, bundle, sourcePath, workspace } = await prepareSharedViews(
    sealObservation({ file }),
    views,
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
      bundle,
      assets: { manifestUrl: server.manifestUrl, structures: server.structures },
      shot: (name: string): WorldShot => {
        const { view, gif } = resolveValidatedPreviewView(
          prepared.kind,
          prepared.declarations,
          name,
          false,
        );
        assert.ok(!gif && view.camera === 'perspective', 'expected a perspective still');
        const { camPos, lookAt } = resolveWorldViewCamera(world, view);
        return {
          camPos,
          lookAt,
          ...worldIntent(view),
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

/** Compile once and return frames in plan order, optionally auditing shadows before the first frame. */
export const captureWorldFrames = async (
  file: string,
  shots: (prepared: Prepared) => readonly WorldShot[],
  options: {
    readonly auditGraphics?: boolean;
    readonly atlasAudit?: boolean;
    readonly lifeShadow?: boolean;
    readonly sharedViews?: SharedViews;
  } = {},
): Promise<Buffer[]> => {
  const workers = Array.from(
    { length: STRUCTURE_WORKERS },
    () => new Worker(path.join(__dirname, 'structureworker.js')),
  );
  const bundled = bundleWorldRender();
  bundled.catch(() => undefined);
  let closeServer: (() => Promise<void>) | undefined;
  try {
    await waitForMeshoptEncoder();
    const snapshot = sealObservation({ file });
    const [sourcePath, ...extra] = snapshot.config.packages.flatMap((pkg) =>
      pkg.manifest.entries.map((entry) => joinPackagePath(pkg.root, entry.path)),
    );
    assert.ok(sourcePath && extra.length === 0, `expected one world entry in ${file}`);
    const structures = compileImportedStructures(workers, sourcePath, snapshot);
    structures.catch(() => undefined);
    const capture = options.sharedViews
      ? await prepareSharedViews(snapshot, options.sharedViews)
      : (() => {
          const prepared = prepare(snapshot);
          assert.equal(prepared.product?.kind, 'world');
          return {
            prepared,
            world: prepared.product.world,
            bundle: prepared.product.bundle,
            sourcePath: prepared.product.sourcePath,
          };
        })();
    assert.equal(capture.sourcePath, sourcePath);
    const { prepared, world, bundle } = capture;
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
    closeServer = served.close;
    const servers = { manifestUrl: served.manifestUrl, structures: served.structures };
    return await withObserverBundle(await bundled, async (browser) => {
      if (options.auditGraphics) await browser.evaluate(monitor);
      const frames: Buffer[] = [];
      for (const shot of shots(prepared)) {
        frames.push(
          await renderShot(
            browser,
            shot,
            servers,
            options.lifeShadow === true && !frames.length,
            options.atlasAudit === true,
          ),
        );
        if (options.auditGraphics)
          assert.deepEqual(await browser.evaluate('window.checkGraphics()'), []);
      }
      return frames;
    });
  } finally {
    await closeServer?.();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};
