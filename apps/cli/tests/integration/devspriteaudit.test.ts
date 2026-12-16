import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { BuildFailure, checkSnapshot } from '@ashfox/asset-build';
import {
  encodeCanonicalPng,
  evaluateSpriteQuality,
  spriteInspectSheetPng,
} from '@ashfox/engine-core';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { prepareWorker } from '../../src/observe/worker';
import { buildDevView } from '../../src/dev/viewerState';
import { inspect } from '../../src/observe/inspect';
import { prepare, readObservationFileSnapshot, sealObservation } from '../../src/observe/prepare';

const root = path.resolve(__dirname, '../../../..');

const FIXTURES = [
  {
    name: 'seed_pouch',
    file: path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
    profile: 'item',
  },
  {
    name: 'moss_brick',
    file: path.join(root, 'docs/showcase/assets/sprites/moss_brick.ashfox'),
    profile: 'tile',
  },
] as const;

const countRgbaAllocations = async <T>(
  rgbaBytes: number,
  run: () => T | Promise<T>,
): Promise<{ readonly value: T; readonly allocations: number }> => {
  const OriginalUint8Array = globalThis.Uint8Array;
  let allocations = 0;
  const TrackedUint8Array = new Proxy(OriginalUint8Array, {
    construct(target, args, newTarget) {
      const instance = Reflect.construct(target, args, newTarget) as Uint8Array;
      if (instance.byteLength === rgbaBytes) allocations += 1;
      return instance;
    },
  });
  globalThis.Uint8Array = TrackedUint8Array;
  try {
    const value = await run();
    return { value, allocations };
  } finally {
    globalThis.Uint8Array = OriginalUint8Array;
  }
};

// Observe the actual CLI-facing encoder and auditor exports; compiler-owned final PNG
// generation is accounted for separately by the canonical checkSnapshot baseline.
const tracePreparation = async <T>(rgbaBytes: number, run: () => T | Promise<T>) => {
  const engine: typeof import('@ashfox/engine-core') = require('@ashfox/engine-core');
  const encode = mock.fn(engine.encodeCanonicalPng);
  const audit = mock.fn(engine.evaluateSpriteQuality);
  const encoder = mock.getter(engine, 'encodeCanonicalPng', () => encode);
  const auditor = mock.getter(engine, 'evaluateSpriteQuality', () => audit);
  try {
    const result = await countRgbaAllocations(rgbaBytes, run);
    return { ...result, encodes: encode.mock.callCount(), audits: audit.mock.callCount() };
  } finally {
    encoder.mock.restore();
    auditor.mock.restore();
  }
};

const verifyFixture = async (fixture: (typeof FIXTURES)[number]): Promise<void> => {
  const snapshot = readObservationFileSnapshot(fixture.file);
  const product = checkSnapshot(snapshot).products[0];
  assert.ok(product?.kind === 'sprite');
  const sprite = product.sprite;
  assert.equal(sprite.profile, fixture.profile);
  const rgbaBytes = sprite.receipt.width * sprite.receipt.height * 4;
  const expectedAudit = evaluateSpriteQuality(sprite);
  const compiled = await countRgbaAllocations(rgbaBytes, () => checkSnapshot(snapshot));

  const checked = await tracePreparation(rgbaBytes, () => prepare(snapshot, { spriteAudit: true }));
  assert.equal(checked.encodes, 0);
  assert.equal(checked.audits, 1);
  assert.equal(checked.allocations, compiled.allocations);
  const cloned = structuredClone(checked.value);
  assert.ok(cloned.sprite?.kind === 'evidence');
  assert.deepEqual(Object.keys(cloned.sprite).sort(), ['audit', 'evidence', 'kind', 'receipt']);
  assert.deepEqual(cloned.sprite.receipt, sprite.receipt);
  assert.deepEqual(cloned.sprite.evidence, sprite.evidence);
  assert.deepEqual(cloned.sprite.audit, expectedAudit);

  const inspected = await tracePreparation(rgbaBytes, () => inspect(cloned));
  assert.deepEqual((inspected.value as { readonly audit: unknown }).audit, expectedAudit);
  const { evidence, evidenceRecords } = inspected.value as {
    evidence: (number | null)[];
    evidenceRecords: typeof sprite.evidence;
  };
  assert.deepEqual(
    evidence.map((index) => (index === null ? null : evidenceRecords[index])),
    sprite.evidence,
  );
  assert.equal(
    new Set(evidenceRecords.map((record) => JSON.stringify(record))).size,
    evidenceRecords.length,
  );
  assert.equal(inspected.encodes, 0);
  assert.equal(inspected.audits, 0);
  assert.equal(inspected.allocations, 0);

  const dev = await tracePreparation(rgbaBytes, () => buildDevView(fixture.file, snapshot));
  assert.equal(dev.encodes, 0);
  assert.equal(dev.audits, 1);
  assert.equal(dev.allocations, compiled.allocations);
  assert.equal(dev.value.ok, true);
  assert.equal(dev.value.kind, 'sprite');
  assert.equal(dev.value.auditScore, Number(expectedAudit.score.toFixed(2)));
  assert.equal(dev.value.png, Buffer.from(sprite.png).toString('base64'));

  const preview = await tracePreparation(rgbaBytes, () =>
    prepare(snapshot, { previewViews: ['default'] }),
  );
  assert.equal(preview.encodes, 0);
  assert.equal(preview.audits, 0);
  assert.equal(preview.allocations, compiled.allocations);
  assert.ok(preview.value.sprite?.kind === 'stage');
  assert.equal(preview.value.sprite.stage, 'final');
  assert.deepEqual(Object.keys(preview.value.sprite).sort(), ['kind', 'png', 'stage']);
  assert.equal(Buffer.compare(preview.value.sprite.png, sprite.png), 0);
  await assert.rejects(() => inspect(preview.value), { code: 'observe.audit' });
};

const verifyStagePreview = async (
  input: ReturnType<typeof sealObservation>,
  name: string,
  stage: 'final' | 'silhouette' | 'shade' | 'grain',
): Promise<void> => {
  const product = checkSnapshot(input).products[0];
  assert.ok(product?.kind === 'sprite');
  const sprite = product.sprite;
  const rgbaBytes = sprite.receipt.width * sprite.receipt.height * 4;
  const prepared = await tracePreparation(rgbaBytes, () =>
    prepare(input, { previewViews: [name] }),
  );
  const cloned = structuredClone(prepared.value);
  assert.ok(cloned.sprite?.kind === 'stage');
  assert.equal(cloned.sprite.stage, stage);
  assert.deepEqual(Object.keys(cloned.sprite).sort(), ['kind', 'png', 'stage']);
  assert.equal(prepared.encodes, stage === 'final' ? 0 : 1);
  assert.equal(prepared.audits, 0);
  const expected = stage === 'final' ? sprite.png : encodeCanonicalPng(sprite.stages[stage]);
  assert.equal(Buffer.compare(cloned.sprite.png, expected), 0);

  const renderer = new ChromeRenderer();
  const start = mock.method(renderer, 'start', async () => {});
  const data = Buffer.from(expected).toString('base64');
  const evaluate = mock.method(renderer, 'evaluate', async (expression: string) => {
    if (expression.startsWith('AshfoxObserver.load(')) {
      assert.equal(
        expression,
        'AshfoxObserver.load(JSON.parse(' + JSON.stringify(JSON.stringify({ png: data })) + '))',
      );
      return undefined;
    }
    return { mime: 'image/png', data };
  });
  const media = await renderMedia(cloned, name, renderer, new AbortController().signal);
  assert.equal(media.mime, 'image/png');
  assert.equal(Buffer.compare(media.bytes, expected), 0);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(evaluate.mock.callCount(), 2);
};

const createPreviewFixture = async () => {
  const baseSource = fs.readFileSync(FIXTURES[0].file, 'utf8');
  const source = baseSource.replace(
    'profile = item;',
    'preview silhouette_only { stage = silhouette; }\n  preview shade_only { stage = shade; }\n  preview default { stage = grain; }\n  preview final_only { stage = final; }\n  preview inspect_sheet { sheet = inspect; }\n  profile = item;',
  );
  const input = { name: 'seed_pouch.ashfox', source };
  const snapshot = sealObservation(input);
  const product = checkSnapshot(snapshot).products[0];
  assert.ok(product?.kind === 'sprite');
  const sprite = product.sprite;
  const rgbaBytes = sprite.receipt.width * sprite.receipt.height * 4;
  const expectedAudit = evaluateSpriteQuality(sprite);
  const compiled = await countRgbaAllocations(rgbaBytes, () => checkSnapshot(snapshot));
  return { input, snapshot, sprite, rgbaBytes, expectedAudit, compiled };
};

type PreviewFixture = Awaited<ReturnType<typeof createPreviewFixture>>;

const verifyPreviewIntents = async (fixture: PreviewFixture): Promise<void> => {
  const { snapshot, sprite, rgbaBytes, expectedAudit, compiled } = fixture;
  for (const [name, stage] of [
    ['silhouette_only', 'silhouette'],
    ['shade_only', 'shade'],
    ['default', 'grain'],
    ['final_only', 'final'],
  ] as const) {
    await verifyStagePreview(snapshot, name, stage);
  }

  // An equipment-style preparation with no observation intent must not resolve
  // the declared default stage or send any raster/media payload.
  const noIntent = await tracePreparation(rgbaBytes, () => prepare(snapshot));
  assert.equal(noIntent.value.sprite, undefined);
  assert.equal(noIntent.encodes, 0);
  assert.equal(noIntent.audits, 0);
  assert.equal(noIntent.allocations, compiled.allocations);

  const dev = await tracePreparation(rgbaBytes, () => prepare(snapshot, { devView: true }));
  assert.ok(dev.value.sprite?.kind === 'dev');
  assert.deepEqual(Object.keys(dev.value.sprite).sort(), ['audit', 'kind', 'png']);
  assert.equal(Buffer.compare(dev.value.sprite.png, sprite.png), 0);
  assert.equal(dev.encodes, 0);
  assert.equal(dev.audits, 1);
  assert.deepEqual(dev.value.sprite.audit, expectedAudit);
  assert.equal(dev.allocations, compiled.allocations);
};

const verifyInspectSheet = async (fixture: PreviewFixture): Promise<void> => {
  const { snapshot, sprite, rgbaBytes, expectedAudit, compiled } = fixture;
  const sheet = await tracePreparation(rgbaBytes, () =>
    prepare(snapshot, { previewViews: ['inspect_sheet'] }),
  );
  assert.equal(sheet.encodes, 0);
  assert.equal(sheet.audits, 1);
  assert.equal(sheet.allocations, compiled.allocations + 1);
  const signal = new AbortController().signal;
  const worker = path.join(root, 'apps/cli/dist/ashfox.cjs');
  const cloned = await prepareWorker(worker, snapshot, signal, { previewViews: ['inspect_sheet'] });
  assert.ok(cloned.sprite?.kind === 'inspect-sheet');
  assert.deepEqual(Object.keys(cloned.sprite).sort(), [
    'audit',
    'height',
    'kind',
    'profile',
    'rgba',
    'width',
  ]);
  assert.equal(cloned.sprite.width, sprite.receipt.width);
  assert.equal(cloned.sprite.height, sprite.receipt.height);
  assert.equal(Buffer.compare(cloned.sprite.rgba, sprite.raster.rgba.copy()), 0);
  assert.deepEqual(cloned.sprite.audit, expectedAudit);

  const renderer = new ChromeRenderer();
  const start = mock.method(renderer, 'start', async () => {
    assert.fail('inspect sheet or failed render must not start Chrome');
  });
  const media = await renderMedia(cloned, 'inspect_sheet', renderer, signal);
  assert.equal(media.mime, 'image/png');
  assert.equal(Buffer.compare(media.bytes, spriteInspectSheetPng(sprite, expectedAudit)), 0);
  assert.equal(start.mock.callCount(), 0);
};

const verifyRenderFailures = async (fixture: PreviewFixture): Promise<void> => {
  const { snapshot, rgbaBytes, expectedAudit, compiled } = fixture;
  const worker = path.join(root, 'apps/cli/dist/ashfox.cjs');
  const signal = new AbortController().signal;
  const renderer = new ChromeRenderer();
  const start = mock.method(renderer, 'start', async () => {
    assert.fail('failed render must not start Chrome');
  });
  // Unknown views must not eagerly encode a fallback stage, and mismatched payloads
  // must fail closed instead of silently rendering another stage or sheet.
  const missing = await tracePreparation(rgbaBytes, () =>
    prepare(snapshot, { previewViews: ['missing'] }),
  );
  assert.equal(missing.value.sprite, undefined);
  assert.equal(missing.encodes, 0);
  assert.equal(missing.audits, 0);
  assert.equal(missing.allocations, compiled.allocations);
  await assert.rejects(
    () => renderMedia(missing.value, 'missing', renderer, signal),
    (err: unknown) => err instanceof BuildFailure && err.code === 'observe.view',
  );
  const checked = await prepareWorker(worker, snapshot, signal, { spriteAudit: true });
  assert.ok(checked.sprite?.kind === 'evidence');
  assert.deepEqual(Object.keys(checked.sprite).sort(), ['audit', 'evidence', 'kind', 'receipt']);
  assert.deepEqual(checked.sprite.audit, expectedAudit);
  const shade = prepare(snapshot, { previewViews: ['shade_only'] });
  await assert.rejects(() => renderMedia(shade, 'default', renderer, signal), {
    code: 'observe.stage',
  });
  await assert.rejects(() => renderMedia(checked, 'inspect_sheet', renderer, signal), {
    code: 'observe.audit',
  });
  assert.equal(start.mock.callCount(), 0);
};

const main = async (): Promise<void> => {
  for (const fixture of FIXTURES) {
    await verifyFixture(fixture);
  }
  const preview = await createPreviewFixture();
  await verifyPreviewIntents(preview);
  await verifyInspectSheet(preview);
  await verifyRenderFailures(preview);
  process.stdout.write(
    `devspriteaudit: verified evidence, dev, selected stages, and inspect-sheet payloads across ${FIXTURES.length} sprite profiles\n`,
  );
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
