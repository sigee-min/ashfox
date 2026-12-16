import assert from 'node:assert/strict';

export function verifyGodotWorld(runtime: string) {
  assert.match(runtime, /var _worlds: Dictionary = \{\}/);
  assert.match(runtime, /_runtime = parent_node\s+manifest = data/);
  assert.match(runtime, /_worlds\[handle\] = true\s+return handle/);
  assert.match(runtime, /^\tfor w in _worlds:\n\t\t[^\n]+/m);
  assert.match(runtime, /^\tfor world in _worlds\.keys\(\):\n\t\t[^\n]+/m);
  assert.match(runtime, /_sky_mat = null[\s\S]*?_chunk_meta_by_key\.clear\(\)\s+manifest = \{\}/);
  assert.match(runtime, /func apply_glb_camera\([\s\S]*?_glb_ashfox\(glb\)/);
  assert.match(runtime, /func apply_glb_look\([\s\S]*?_glb_ashfox\(glb\)/);
}
