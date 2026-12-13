import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModelGlbScene, type ModelEquipmentInput } from '@ashfox/render-core';
import { mock } from 'node:test';
import { runInNewContext } from 'node:vm';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';
import { runMediaCommand } from '../../src/observe/cli';
import { mergeEquipmentSpecs, resolveRenderEquipment } from '../../src/observe/equipment';
import { readInput } from '../../src/observe/read';

const main = async (): Promise<void> => {
  const slots = ['__proto__', 'constructor', 'toString', 'main_hand', 'quotes"\\\n雪'];
  for (const slot of slots) {
    const bindings = JSON.parse(JSON.stringify({ [slot]: 'missing.glb' }));
    for (const merged of [
      mergeEquipmentSpecs(undefined, bindings),
      mergeEquipmentSpecs(bindings, undefined),
    ]) {
      assert.ok(merged);
      assert.deepEqual(Object.entries(merged), [[slot, 'missing.glb']]);
      assert.equal(Object.getPrototypeOf(merged), Object.prototype);
    }
    assert.throws(() => mergeEquipmentSpecs(bindings, bindings), {
      code: 'observe.arguments',
      message: `Duplicate equipment slot: ${slot}`,
    });
    await assert.rejects(
      runMediaCommand(
        ['render', 'unused.ashfox', '--equip', `${slot}=a.glb`, '--equip', `${slot}=b.glb`],
        '',
        new AbortController().signal,
      ),
      { code: 'observe.arguments', message: `Duplicate --equip slot: ${slot}` },
    );
  }
  assert.equal(mergeEquipmentSpecs(undefined, undefined), undefined);
  assert.equal(mergeEquipmentSpecs({}, {}), undefined);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-equipment-keys-'));
  try {
    // Transport-only bytes: the resolver reads GLBs; the renderer validates their contents.
    const bytes = new Uint8Array([1, 2, 3]);
    fs.writeFileSync(path.join(temp, 'gear.glb'), bytes);
    const input = readInput(
      JSON.parse(
        JSON.stringify({
          file: path.join(temp, 'host.ashfox'),
          equipment: Object.fromEntries(slots.map((slot) => [slot, 'gear.glb'])),
        }),
      ),
    );
    const resolved = await resolveRenderEquipment(input, '', new AbortController().signal);
    assert.ok(resolved);
    assert.deepEqual(Object.keys(resolved), [...slots].sort());
    assert.equal(Object.getPrototypeOf(resolved), Object.prototype);
    for (const slot of slots) assert.deepEqual(resolved[slot], { kind: 'glb', bytes });
    const prepared = prepare(
      sealObservation({
        file: path.resolve(
          __dirname,
          '../../../../docs/showcase/assets/models/tideline_heron.ashfox',
        ),
      }),
    );
    assert.ok(prepared.document);
    const document = prepared.document;
    const renderer = new ChromeRenderer();
    const start = mock.method(renderer, 'start', async () => {});
    const evaluate = mock.method(renderer, 'evaluate', async (expression: string) => {
      return runInNewContext(expression, {
        AshfoxObserver: {
          load(payload: { equipment: Record<string, ModelEquipmentInput> }) {
            assert.deepEqual(Object.keys(payload.equipment), [...slots].sort());
            for (const slot of slots) assert.ok(Object.hasOwn(payload.equipment, slot));
            assert.equal(Object.hasOwn(Object.getPrototypeOf(payload.equipment), 'kind'), false);
            return loadModelGlbScene(document, { equipment: payload.equipment });
          },
        },
      });
    });
    try {
      await assert.rejects(
        renderMedia(
          { ...prepared, equipment: resolved },
          'default',
          renderer,
          new AbortController().signal,
        ),
        { code: 'equip.unknown-socket' },
      );
    } finally {
      evaluate.mock.restore();
      start.mock.restore();
    }

    for (const slot of slots) {
      await assert.rejects(
        resolveRenderEquipment(
          {
            ...input,
            equipment: { [slot]: 'missing.glb' },
          },
          '',
          new AbortController().signal,
        ),
        {
          code: 'observe.equipment',
          message: `Equipment file not found: ${path.join(temp, 'missing.glb')}`,
        },
      );
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  console.log('equipment transport keys and duplicate diagnostics ok');
};
void main();
