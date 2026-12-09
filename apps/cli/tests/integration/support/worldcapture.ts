import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { waitForMeshoptEncoder, type WorldProduct } from '@ashfox/engine-core';
import { mimeTypeForPath } from '@ashfox/internal-contracts';
import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../../src/observe/chrome';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import { startWorldAssetServer } from '../../../src/observe/worldServer';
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
        name: 'world-atlas-audit',
        setup(bundle) {
          bundle.onLoad({ filter: /[/\\]worldRender\.ts$/ }, ({ path: file }) => {
            const audit = path.join(__dirname, 'worldatlasaudit.ts');
            const lifeShadow = path.join(__dirname, 'worldlifeshadow.ts');
            const source = fs.readFileSync(file, 'utf8');
            const insertion = 'atmo.update(camera, 0);';
            assert.ok(source.includes(insertion));
            return {
              loader: 'ts',
              contents:
                `import { auditWorldAtlas } from ${JSON.stringify(audit)};\n` +
                `export { auditLifeShadow } from ${JSON.stringify(lifeShadow)};\n` +
                (atlasAudit
                  ? source.replace(insertion, `${insertion} auditWorldAtlas(worldRoot);`)
                  : source),
            };
          });
        },
      },
    ],
  });
  return result.outputFiles[0]!.text;
};

const STRUCTURE_WORKERS = Math.max(1, Math.min(3, os.availableParallelism() - 1));

/**
 * Compiles the world's settlement structure GLBs, dealt round-robin over worker threads,
 * so they build while the main thread builds the world GLB bundle.
 */
const compileStructures = (
  workers: readonly Worker[],
  world: WorldProduct,
  sourcePath: string,
  files: Prepared['files'],
): Promise<ReadonlyMap<string, Uint8Array>> => {
  const ids = [
    ...new Set(world.settlements.flatMap((s) => s.placements.map((p) => p.structure))),
  ].sort();
  const shares = workers.map(
    (_, i) => new Set(ids.filter((_, index) => index % workers.length === i)),
  );
  const compiled = workers.map(
    (worker, i) =>
      new Promise<[string, Uint8Array][]>((resolve, reject) => {
        worker.once('error', reject);
        worker.once('message', (reply: { ok: boolean; glbs?: []; error?: string }) =>
          reply.ok ? resolve(reply.glbs!) : reject(new Error(reply.error)),
        );
        const settlements = world.settlements.map((settlement) => ({
          ...settlement,
          placements: settlement.placements.filter((p) => shares[i]!.has(p.structure)),
        }));
        worker.postMessage({
          world: { ...world, settlements },
          sourcePath,
          files,
        });
      }),
  );
  return Promise.all(compiled).then((parts) => {
    const glbs = new Map(parts.flat());
    assert.deepEqual([...glbs.keys()].sort(), ids, 'every placed structure must compile');
    return glbs;
  });
};

/** Serves structure GLBs the way the CLI world asset server does. */
const serveStructures = async (glbs: ReadonlyMap<string, Uint8Array>) => {
  const handle = await startLoopbackServer({
    corsMode: 'opaque',
    onRequest: (_req, res, url, cors) => {
      const bytes = glbs.get(url.pathname.replace(/^\/structures\/|\.glb$/g, ''));
      res.writeHead(bytes ? 200 : 404, {
        ...cors,
        Connection: 'close',
        ...(bytes ? { 'Content-Type': mimeTypeForPath(url.pathname) } : {}),
      });
      res.end(bytes);
    },
  });
  const urls = Object.fromEntries(
    [...glbs.keys()].map((id) => [id, `${handle.baseUrl}/structures/${id}.glb`]),
  );
  return { urls, close: handle.close };
};

/** Renders one shot in its own browser against the shared world and structure servers. */
const renderShot = async (
  browser: ChromeRenderer,
  { width, height, ...view }: WorldShot,
  servers: { readonly manifestUrl: string; readonly structures: Record<string, string> },
  lifeShadow: boolean,
): Promise<Buffer> => {
  await browser.start();
  if (lifeShadow) await browser.evaluate('WorldTextureTest.auditLifeShadow()');
  const payload = { ...view, ...servers };
  const frame = (await browser.evaluate(
    `WorldTextureTest.renderWorldObservation(${JSON.stringify(payload)}, ${width}, ${height})`,
  )) as { readonly data?: unknown };
  assert.ok(typeof frame?.data === 'string', 'world render must return PNG data');
  return Buffer.from(frame.data, 'base64');
};

/**
 * Compiles a world once and renders every shot from that one build, each in its own
 * browser so the renders run concurrently. `atlasAudit` runs the Thornhold atlas audit on
 * each frame; `lifeShadow` audits resident shadows first. Returns each frame's PNG bytes.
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
    const prepared = prepare(sealObservation({ file }));
    assert.equal(prepared.product?.kind, 'world');
    const { world, bundle, sourcePath } = prepared.product;
    const structures = compileStructures(workers, world, sourcePath, prepared.files);
    structures.catch(() => undefined);
    await waitForMeshoptEncoder();
    // No source files: the structure GLBs come from the workers instead.
    const server = await startWorldAssetServer(world, bundle, sourcePath, []);
    closers.push(server.close);
    const structureServer = await serveStructures(await structures);
    closers.push(structureServer.close);
    globals.ASHFOX_OBSERVER_BUNDLE = await bundled;
    const servers = { manifestUrl: server.manifestUrl, structures: structureServer.urls };
    return await Promise.all(
      shots(prepared).map((shot, i) => {
        const browser = new ChromeRenderer();
        browsers.push(browser);
        return renderShot(browser, shot, servers, i === 0 && options.lifeShadow === true);
      }),
    );
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await Promise.all(browsers.map((browser) => browser.close()));
    for (const close of closers) await close();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
};
