import { presetLook, captureStudio } from '../../src/observe/studioLook';
import { resolveValidatedPreviewView } from '../../src/observe/viewValidation';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import { buildDevView, type DevView } from '../../src/dev/viewerState';
import { ChromeRenderer } from '../../src/observe/chrome';
import type { Prepared } from '../../src/observe/contract';
import { renderMedia } from '../../src/observe/operations';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';

const fixtures = [
  { name: 'prismatic_ripple', loop: 'loop', duration: 1.2, view: 'flipbook', gif: false },
  { name: 'spore_bloom', loop: 'once', duration: 1.6, view: 'animation', gif: true },
] as const;

type Fixture = (typeof fixtures)[number];

const verifyCapture = async (
  prepared: Prepared,
  fixture: Fixture,
  payload: NonNullable<DevView['vfx']>,
): Promise<void> => {
  // Capture receives the worker-cloned preparation.
  const cloned = structuredClone(prepared);
  const renderer = new ChromeRenderer();
  const start = mock.method(renderer, 'start', async () => {});
  const mediaBytes = Buffer.from([1, 2, 3, 4]);
  const mime = fixture.gif ? 'image/gif' : 'image/png';
  const expectedLoad =
    'AshfoxObserver.load(JSON.parse(' +
    JSON.stringify(
      encodeTransportJson({
        vfx: payload,
        studio: captureStudio(
          resolveValidatedPreviewView(prepared.kind, prepared.declarations, fixture.view, false)
            .view,
          payload.look,
        ),
      }),
    ) +
    '))';
  const failure = new Error('renderer failure');
  let failCapture = false;
  const evaluate = mock.method(renderer, 'evaluate', async (expression: string) => {
    if (expression.startsWith('AshfoxObserver.load(')) {
      assert.ok(expression === expectedLoad, 'capture sends the prepared bytes and VFX metadata');
      return undefined;
    }
    assert.ok(expression.startsWith('AshfoxObserver.capture('));
    assert.ok(expression.endsWith(',' + fixture.gif + ')'));
    if (failCapture) throw failure;
    return { mime, data: mediaBytes.toString('base64') };
  });
  const signal = new AbortController().signal;
  await assert.rejects(() => renderMedia(cloned, 'missing', renderer, signal), {
    code: 'observe.view',
  });
  await assert.rejects(() => renderMedia(cloned, fixture.view, renderer, AbortSignal.abort()), {
    code: 'observe.cancelled',
  });
  assert.equal(start.mock.callCount(), 0);
  const media = await renderMedia(cloned, fixture.view, renderer, signal);
  assert.equal(media.mime, mime);
  assert.equal(Buffer.compare(media.bytes, mediaBytes), 0);
  assert.equal(evaluate.mock.callCount(), 2);
  failCapture = true;
  await assert.rejects(() => renderMedia(cloned, fixture.view, renderer, signal), failure);
  assert.equal(evaluate.mock.callCount(), 4);
};

const verifyFixture = async (fixture: Fixture): Promise<void> => {
  const name = fixture.name + '.ashfox';
  const source = fs
    .readFileSync(path.resolve(__dirname, '../../../../docs/showcase/assets/vfx', name), 'utf8')
    .replace('loop = once;', `loop = ${fixture.loop};`)
    .replace('  preview peak {', '  preview animation { kind = gif; fps = 8; }\n  preview peak {');
  const snapshot = sealObservation({ source, name });
  // Trace the actual emitter used by directory compilation, not just the CLI-facing barrel.
  const exporter: typeof import('../../../../packages/engine-core/src/export/targets/gltf/vfx/vfxGltf') = require('../../../../packages/engine-core/src/export/targets/gltf/vfx/vfxGltf');
  const emit = mock.fn(exporter.emitVfxGlb);
  const emitter = mock.getter(exporter, 'emitVfxGlb', () => emit);
  try {
    const prepared = await prepareObservation(snapshot, { previewViews: [fixture.view] });
    const product = prepared.product;
    assert.ok(product?.kind === 'vfx');
    assert.equal(emit.mock.callCount(), 1);
    assert.ok(product.glb === emit.mock.calls[0]!.result);
    assert.equal(product.vfx.loop, fixture.loop);
    assert.equal(product.vfx.durationSeconds, fixture.duration);
    const payload = {
      look: presetLook('moonlit_lantern'),
      glb: product.glb,
      durationSeconds: fixture.duration,
      loop: fixture.loop,
      flipbookManifest: product.vfx.flipbookManifest,
    };

    await verifyCapture(prepared, fixture, payload);
    assert.equal(emit.mock.callCount(), 1, 'capture and failures must not reserialize a GLB');

    // Dev compiles a fresh snapshot and must reuse the emitted buffer by reference.
    const dev = buildDevView(name, snapshot);
    assert.equal(emit.mock.callCount(), 2, 'dev preparation must emit exactly one GLB');
    assert.equal(dev.ok, true);
    assert.equal(dev.kind, 'vfx');
    assert.equal(dev.entry, product.entry.entryName);
    assert.equal(dev.auditScore, null);
    assert.deepEqual(dev.diagnostics, []);
    assert.ok(dev.vfx);
    assert.equal(dev.vfx.look.preset, 'moonlit_lantern');
    assert.ok(dev.vfx.glb === emit.mock.calls[1]!.result, 'dev reuses the emitted GLB instance');
    assert.equal(Buffer.compare(dev.vfx.glb, product.glb), 0);
    assert.equal(dev.vfx.durationSeconds, payload.durationSeconds);
    assert.equal(dev.vfx.loop, payload.loop);
    assert.deepEqual(dev.vfx.flipbookManifest, payload.flipbookManifest);
  } finally {
    emitter.mock.restore();
  }
};

const verify = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  for (const fixture of fixtures) await verifyFixture(fixture);
};

void verify();
