import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  joinPackagePath,
  waitForMeshoptEncoder,
  worldNpcFile,
  type WorldGltfBundle,
  type WorldProduct,
} from '@ashfox/engine-core';
import { compileWorldLifeModels } from '@ashfox/asset-build';
import { mimeTypeForPath } from '@ashfox/internal-contracts';
import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../../src/observe/chrome';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import { startLoopbackServer } from '../../../src/shared/loopback';

const { SDK_TEXT_LOADERS } = require('../../../../../scripts/shared/sdkLibrary') as {
  readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
};

const root = path.resolve(__dirname, '../../../../..');

/** One camera of a world capture; `stage` and `fovDeg` default as in the CLI renderer. */
export interface WorldShot {
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly stage?: string;
  readonly fovDeg?: number;
  readonly width: number;
  readonly height: number;
  /** Test-only control frame hides world life while preserving the scene and camera. */
  readonly withoutLife?: boolean;
}

type Prepared = ReturnType<typeof prepare>;

/** The camera `ashfox render <world> --view <name>` resolves for a declared perspective view. */
export const declaredWorldShot = (prepared: Prepared, name: string): WorldShot => {
  const spec = prepared.declarations.previews.find((preview) => preview.name === name);
  assert.ok(spec?.position && spec.target, `${name} must declare position and target`);
  assert.ok(spec.width && spec.height, `${name} must declare width and height`);
  return {
    camPos: spec.position,
    lookAt: spec.target,
    ...(spec.fov !== undefined ? { fovDeg: spec.fov } : {}),
    ...(spec.stage && spec.stage !== 'final' ? { stage: spec.stage } : {}),
    width: spec.width,
    height: spec.height,
  };
};

/** worldRender.ts, optionally with the Thornhold atlas audit after the first atmosphere update. */
const bundleWorldRender = async (atlasAudit: boolean): Promise<string> => {
  const result = await build({
    entryPoints: [path.join(root, 'packages/render-core/src/worldRender.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'WorldTextureTest',
    loader: SDK_TEXT_LOADERS,
    write: false,
    plugins: [
      {
        name: 'world-capture-audits',
        setup(bundle) {
          bundle.onLoad({ filter: /[/\\]worldRender\.ts$/ }, ({ path: file }) => {
            const audit = path.join(__dirname, 'worldatlasaudit.ts');
            const lifeShadow = path.join(__dirname, 'worldlifeshadow.ts');
            const source = fs.readFileSync(file, 'utf8');
            const insertion = 'atmo.update(camera, 0);';
            const signature = 'height: number,\n): Promise<{ readonly mime:';
            assert.ok(source.includes(insertion) && source.includes(signature));
            const instrumented = source.replace(
              signature,
              `height: number, withoutLife = false,\n): Promise<{ readonly mime:`,
            );
            const auditInsertion = `${insertion} if (withoutLife) life.group.visible = false;`;
            const update = atlasAudit
              ? `${auditInsertion} auditWorldAtlas(worldRoot);`
              : auditInsertion;
            return {
              loader: 'ts',
              contents:
                `import { auditWorldAtlas } from ${JSON.stringify(audit)};\n` +
                `export { auditLifeShadow } from ${JSON.stringify(lifeShadow)};\n` +
                instrumented.replace(insertion, update),
            };
          });
        },
      },
    ],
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

/**
 * Serves the world GLB bundle the world compile already built, its placed structure GLBs and
 * its resident `npcs/` sidecars, at the paths the CLI world asset server uses. Every placed
 * structure must compile.
 */
const serveWorld = async (
  world: WorldProduct,
  bundle: WorldGltfBundle,
  compiled: ReadonlyMap<string, Uint8Array>,
  npcs: readonly { readonly path: string; readonly bytes: Uint8Array }[],
) => {
  const placed = [
    ...new Set(world.settlements.flatMap((s) => s.placements.map((p) => p.structure))),
  ].sort();
  assert.deepEqual(
    placed.filter((id) => !compiled.has(id)),
    [],
    'every placed structure must compile',
  );
  const files = new Map<string, Uint8Array>([
    [bundle.manifestPath, Buffer.from(bundle.manifestJson, 'utf8')],
    [bundle.horizonGlbPath, bundle.horizonGlbBytes],
    ...bundle.textures.map((tex): [string, Uint8Array] => [tex.path, tex.bytes]),
    ...bundle.chunks.map((chunk): [string, Uint8Array] => [chunk.glbPath, chunk.glbBytes]),
    ...placed.map((id): [string, Uint8Array] => [`structures/${id}.glb`, compiled.get(id)!]),
    ...npcs.map((npc): [string, Uint8Array] => [npc.path, npc.bytes]),
  ]);
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.set(bundle.canopyGlbPath, bundle.canopyGlbBytes);
  }
  const handle = await startLoopbackServer({
    requireCapability: true,
    onRequest: (_req, res, url, cors) => {
      const bytes = files.get(url.pathname.replace(/^\/+/, ''));
      res.writeHead(bytes ? 200 : 404, {
        ...cors,
        Connection: 'close',
        ...(bytes ? { 'Content-Type': mimeTypeForPath(url.pathname) } : {}),
      });
      res.end(bytes);
    },
  });
  const structures = Object.fromEntries(
    placed.map((id) => [id, `${handle.baseUrl}/structures/${id}.glb`]),
  );
  return { manifestUrl: `${handle.baseUrl}/${bundle.manifestPath}`, structures, handle };
};

/** Renders one shot in a started browser against the shared world and structure servers. */
const renderShot = async (
  browser: ChromeRenderer,
  { width, height, withoutLife = false, ...view }: WorldShot,
  servers: { readonly manifestUrl: string; readonly structures: Record<string, string> },
  lifeShadow: boolean,
): Promise<Buffer> => {
  if (lifeShadow)
    await browser.evaluate(
      `WorldTextureTest.auditLifeShadow(${JSON.stringify(servers.manifestUrl)})`,
    );
  const payload = { ...view, ...servers };
  const frame = (await browser.evaluate(
    `WorldTextureTest.renderWorldObservation(${JSON.stringify(payload)}, ${width}, ${height}, ${withoutLife})`,
  )) as { readonly data?: unknown };
  assert.ok(typeof frame?.data === 'string', 'world render must return PNG data');
  return Buffer.from(frame.data, 'base64');
};

/** Shots share the compile, but each lane owns its browser until every lane settles. */
const renderPlannedShots = async (
  planned: readonly WorldShot[],
  servers: Parameters<typeof renderShot>[2],
  browsers: ChromeRenderer[],
  auditLife: boolean,
): Promise<Buffer[]> => {
  const frames: Buffer[] = new Array(planned.length);
  const lanes = Math.min(SHOT_BROWSERS, planned.length);
  const settled = await Promise.allSettled(
    Array.from({ length: lanes }, async (_, lane) => {
      const browser = new ChromeRenderer();
      browsers.push(browser);
      await browser.start();
      for (let i = lane; i < planned.length; i += lanes) {
        frames[i] = await renderShot(browser, planned[i]!, servers, i === 0 && auditLife);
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
  const bundled = bundleWorldRender(options.atlasAudit ?? false);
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
    const served = await serveWorld(world, bundle, await structures, npcs);
    closers.push(served.handle.close);
    globals.ASHFOX_OBSERVER_BUNDLE = await bundled;
    const servers = { manifestUrl: served.manifestUrl, structures: served.structures };
    return await renderPlannedShots(
      shots(prepared),
      servers,
      browsers,
      options.lifeShadow === true,
    );
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await Promise.all(browsers.map((browser) => browser.close()));
    for (const close of closers) await close();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};
