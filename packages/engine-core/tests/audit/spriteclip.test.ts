import assert from 'node:assert/strict';
import { evaluateSpriteQuality } from '../../src/audit/sprite/evaluate';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { beginClipLayer, createTelemetryDraft } from '../../src/compiler/sprite/track';
import {
  DISABLED_GRAIN,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
} from '../../src/project/sprite/contract';

const materials: SpriteDocument['materials'] = [
  { id: 'base', ramp: { mode: 'auto', base: '#304050', preset: 'cool' } },
];
const ramps = buildMaterialRamps(materials);
const shape = { kind: 'rect', x: 0, y: 0, width: 64, height: 64 } as const;
const mask: SpriteMask = {
  id: 'square',
  width: 64,
  height: 64,
  mirror: 'none',
  shapes: [{ mode: 'add', shape }],
};
const paint = {
  material: 'base',
  shade: { form: 'flat' },
  grain: DISABLED_GRAIN,
  mirror: 'none',
} as const;
const target: SpriteLayer = {
  ...paint,
  id: 'target',
  op: 'shape',
  clip: 'canvas',
  shape: { kind: 'rect', x: 16, y: 16, width: 32, height: 32 },
};
const clip = { clip_to: target.id, inset: 2 };
const consumers: readonly SpriteLayer[] = [
  { ...paint, ...clip, id: 'rect', op: 'shape', shape },
  { ...paint, ...clip, id: 'part', op: 'part', mask: mask.id, at: [0, 0] },
  {
    ...clip,
    id: 'pattern',
    op: 'pattern',
    material: 'base',
    pattern: { kind: 'solid' },
  },
  { ...clip, id: 'erase', op: 'erase', shape, mirror: 'none' },
];

const render = (layers: readonly SpriteLayer[]) =>
  paintSpriteStages(
    {
      materials,
      masks: [mask],
      item: {
        id: 'clipping',
        canvas: [64, 64],
        profile: 'item',
        layers: [target, ...layers],
      },
    },
    ramps,
  ).final;

assert.equal(render([]).telemetry.clipLayerCount, 0);
for (const layer of consumers) {
  const { telemetry, evidence } = render([layer]);
  assert.equal(telemetry.clipLayerCount, 1, layer.op);
  assert.equal(telemetry.clipOverflowCount, 0, layer.op);
  assert.equal(evidence[32 * 64 + 16]?.layer, target.id, layer.op);
  assert.equal(
    evidence[32 * 64 + 32]?.layer,
    layer.op === 'erase' ? undefined : layer.id,
    layer.op,
  );
}
const empty = render([
  {
    ...paint,
    ...clip,
    id: 'outside',
    op: 'shape',
    shape: { ...shape, width: 8 },
  },
]);
assert.equal(empty.telemetry.clipLayerCount, 1);
assert.equal(empty.telemetry.clipOverflowCount, 0);

const { raster, telemetry } = render(consumers);
const gate = (stats: typeof telemetry) =>
  evaluateSpriteQuality({
    profile: 'item',
    raster,
    telemetry: stats,
  }).hardGates.find((g) => g.id === 'clip_containment');
assert.equal(telemetry.clipLayerCount, 4);
assert.equal(gate(telemetry)?.passed, true);
assert.match(gate(telemetry)!.message, /4 clipped, 0 overflow/);

// Inject escaped coverage at the recorder boundary without breaking the rasterizer.
const draft = createTelemetryDraft();
const record = beginClipLayer(draft, new Float32Array([0.5, 1]), 1);
assert.ok(record);
record(0, 1);
record(1, 0.05);
assert.equal(draft.clipOverflowCount, 0);
record(1, 0.06);
assert.equal(draft.clipOverflowCount, 1);
assert.equal(gate({ ...telemetry, clipOverflowCount: draft.clipOverflowCount })?.passed, false);
