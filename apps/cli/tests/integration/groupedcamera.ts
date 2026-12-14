import assert from 'node:assert/strict';
import { parseWorldSource } from '@ashfox/engine-core';
const { writeWorldPreview, createCameraPanel } = require('../../../site/src/studio/camera.js') as {
  writeWorldPreview: (source: string, name: string, key: string, value: string) => string;
  createCameraPanel: (panel: {
    replaceChildren: (...children: unknown[]) => void;
  }) => (source: string, write: (source: string) => void) => void;
};
const source = `ashfox 1 world tidal_glass {
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
 preview { quality = ((high)); camera { focus = ( /*outer*/ (subject /*inner*/) ); } }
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
const preview = parseWorldSource(result).previews[0]!;
assert.equal(preview.camera?.focus, 'auto_center');
assert.equal(preview.properties.quality, 'balanced');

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
