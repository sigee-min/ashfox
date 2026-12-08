import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BuildFailure, checkSnapshot } from '@ashfox/asset-build';
import { evaluateSpriteQuality } from '@ashfox/engine-core';
import { buildDevView } from '../../src/dev/viewerState';
import { inspect } from '../../src/observe/inspect';
import { prepare, readObservationFileSnapshot, sealObservation } from '../../src/observe/prepare';

const root = path.resolve(__dirname, '../../../..');

const FIXTURES = [
  {
    name: 'arcane_ingot',
    file: path.join(root, 'showcase/assets/sprites/arcane_ingot.ashfox'),
    profile: 'item',
  },
  {
    name: 'mossy_cobble',
    file: path.join(root, 'showcase/assets/sprites/mossy_cobble.ashfox'),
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

const verifyFixture = async (fixture: (typeof FIXTURES)[number]): Promise<void> => {
  const snapshot = readObservationFileSnapshot(fixture.file);

  const baseline = await countRgbaAllocations(0, () => checkSnapshot(snapshot));
  const product = baseline.value.products[0];
  assert.ok(product && product.kind === 'sprite', `${fixture.name}: expected sprite product`);
  assert.equal(product.sprite.profile, fixture.profile);

  const rgbaBytes = product.sprite.receipt.width * product.sprite.receipt.height * 4;
  const expectedAudit = evaluateSpriteQuality({
    profile: product.sprite.profile,
    raster: product.sprite.raster,
    telemetry: product.sprite.telemetry,
  });

  // Ordinary previews (omitted options or default view) skip sprite audit scoring completely.
  const previewDefault = prepare(snapshot);
  assert.ok(previewDefault.sprite, `${fixture.name}: default preview sprite missing`);
  assert.equal(previewDefault.sprite.audit, undefined);
  assert.equal(prepare(snapshot, { previewView: 'default' }).sprite?.audit, undefined);
  await assert.rejects(
    () => inspect(previewDefault),
    (err: unknown) => err instanceof BuildFailure && err.code === 'observe.audit',
  );

  // Opt-in audit (check/inspect and dev) computes exact score directly from canonical raster
  // with zero additional full-size RGBA allocations beyond Prepared.sprite.rgba.
  const compileRun = await countRgbaAllocations(rgbaBytes, () => checkSnapshot(snapshot));
  const prepareRun = await countRgbaAllocations(rgbaBytes, () =>
    prepare(snapshot, { spriteAudit: true }),
  );
  const devViewRun = await countRgbaAllocations(rgbaBytes, () =>
    buildDevView(fixture.file, snapshot),
  );
  const inspectRun = await countRgbaAllocations(rgbaBytes, () => inspect(prepareRun.value));

  assert.ok(prepareRun.value.sprite, `${fixture.name}: prepared sprite missing`);
  assert.deepEqual(prepareRun.value.sprite.audit, expectedAudit);

  const cloned = structuredClone(prepareRun.value);
  assert.deepEqual(cloned.sprite?.audit, expectedAudit);

  assert.equal(devViewRun.value.ok, true);
  assert.equal(devViewRun.value.kind, 'sprite');
  assert.equal(devViewRun.value.auditScore, Number(expectedAudit.score.toFixed(2)));

  const inspectResult = inspectRun.value as { readonly audit: unknown };
  assert.deepEqual(inspectResult.audit, expectedAudit);

  assert.equal(
    prepareRun.allocations,
    compileRun.allocations + 1,
    `${fixture.name}: prepare allocated unexpected full-size RGBA copies (${prepareRun.allocations} vs ${compileRun.allocations} + 1)`,
  );
  assert.equal(
    devViewRun.allocations,
    prepareRun.allocations,
    `${fixture.name}: buildDevView allocated extra full-size RGBA copies (${devViewRun.allocations} vs ${prepareRun.allocations})`,
  );
  assert.equal(
    inspectRun.allocations,
    0,
    `${fixture.name}: inspect allocated unexpected full-size RGBA copies (${inspectRun.allocations})`,
  );
};

const verifyPreviewViewOptIn = async (): Promise<void> => {
  const baseSource = fs.readFileSync(FIXTURES[0].file, 'utf8');
  const source = baseSource.replace(
    'profile = item;',
    'preview shade_only { stage = shade; }\n  preview inspect_sheet { sheet = inspect; }\n  profile = item;',
  );
  const snapshot = sealObservation({ name: 'arcane_ingot.ashfox', source });
  const compiled = checkSnapshot(snapshot);
  const product = compiled.products[0];
  assert.ok(product && product.kind === 'sprite');
  const rgbaBytes = product.sprite.receipt.width * product.sprite.receipt.height * 4;
  const expectedAudit = evaluateSpriteQuality({
    profile: product.sprite.profile,
    raster: product.sprite.raster,
    telemetry: product.sprite.telemetry,
  });

  // Ordinary stage preview skips audit; inspect-sheet preview opts in with zero duplicate copies.
  assert.equal(prepare(snapshot, { previewView: 'shade_only' }).sprite?.audit, undefined);
  const compileRun = await countRgbaAllocations(rgbaBytes, () => checkSnapshot(snapshot));
  const sheetRun = await countRgbaAllocations(rgbaBytes, () =>
    prepare(snapshot, { previewView: 'inspect_sheet' }),
  );
  assert.deepEqual(sheetRun.value.sprite?.audit, expectedAudit);
  assert.equal(sheetRun.allocations, compileRun.allocations + 1);
};

const main = async (): Promise<void> => {
  for (const fixture of FIXTURES) {
    await verifyFixture(fixture);
  }
  await verifyPreviewViewOptIn();
  process.stdout.write(
    `devspriteaudit: verified preview opt-out and zero duplicate RGBA copies across ${FIXTURES.length} sprite profiles\n`,
  );
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
