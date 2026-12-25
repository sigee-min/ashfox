import { writeWorldPreview } from './support/cameraPanel';
import assert from 'node:assert/strict';
import { resolveRegionalViews } from '@ashfox/engine-core/exports/regional';
import { regionalSource } from '../../../../packages/engine-core/tests/support/regionalworld';
const { createCameraPanel } = require('../../../site/src/studio/camera.js') as {
  createCameraPanel: (panel: {
    replaceChildren: (...children: unknown[]) => void;
  }) => (source: string, write: (source: string) => void) => void;
};
const source = `ashfox 1 world tidal_glass {
 import "./kit.ashfox" as k; seed = 11; block = 1m; eye_above = 32m; travel = (64m, 64m); projection_scale = 76;
 terrain ground { preset = k.land; size = (64m, 64m); }
 preview default { quality = high; camera { focus = /*outer*/ subject /*inner*/; } }
}`;
const edit = (text: string) =>
  writeWorldPreview(
    writeWorldPreview(text, 'default', 'focus', 'auto_center'),
    'default',
    'quality',
    'balanced',
  );
const result = edit(source);
assert.equal(result, source.replace('subject', 'auto_center').replace('high', 'balanced'));
assert.equal(edit(result), result);
const kit = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; } }`;
const world = regionalSource({ 'a/kit.ashfox': kit, 'a/w.ashfox': result });
const preview = resolveRegionalViews(world, { previewViews: ['default'] }).previews[0]!;
assert.equal(preview.resolvedCamera?.focus, 'auto_center');
assert.equal(preview.quality, 'balanced');

const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
try {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => ({ append() {}, addEventListener() {} }) },
  });
  let count = 0;
  const show = createCameraPanel({
    replaceChildren(...children) {
      count = children.length;
    },
  });
  show(source, () => {});
  assert.ok(count > 1);
  show(source.replace(/camera \{ focus.*?; \}/, 'camera = (( /*map*/ top ));'), () => {});
  assert.equal(count, 1);
} finally {
  if (original) Object.defineProperty(globalThis, 'document', original);
  else Reflect.deleteProperty(globalThis, 'document');
}
