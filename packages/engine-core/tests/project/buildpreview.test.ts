import assert from 'node:assert/strict';
import {
  MODEL_BUILD_PREVIEW_CONTRACT,
  isModelBuildCamera,
  parseStructureSource,
  validateModelBuildPreview,
} from '../../src';
import { createPresetLookResolver } from '../../src/compiler/look/resolve';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';
import { STD_LOOK_LIBRARY } from '../support/look';

const resolveLook = createPresetLookResolver('hero.ashfox', (p) =>
  STD_LOOK_LIBRARY.get(virtualLibrarySpecifierFromPath(p) ?? ''),
);
const modelPreview = (properties: Record<string, unknown>) =>
  validateSinglePreview(
    'model',
    { name: 'build_replay', properties },
    new Set(),
    'hero.ashfox',
    resolveLook,
  );

// 1. Model mode = "build" SSOT positive cases: declaration and validator agree.
const defaultBuild = modelPreview({ kind: 'gif', mode: 'build' });
assert.equal(defaultBuild.mode, 'build');
assert.equal(validateModelBuildPreview(defaultBuild), null);

for (const camera of MODEL_BUILD_PREVIEW_CONTRACT.cameras) {
  assert.equal(isModelBuildCamera(camera), true);
  const spec = modelPreview({
    kind: 'gif',
    mode: 'build',
    camera,
    size: [640, 360],
    fps: 10,
    background: 'environment',
    zoom: 1,
    time: 0,
    textures: true,
    wireframe: false,
    skeleton: false,
  });
  assert.equal(spec.camera, camera);
  assert.equal(validateModelBuildPreview(spec), null);
}

for (const look of ['sunlit_voxel', 'golden_hour', 'moonlit_lantern'] as const) {
  const spec = modelPreview({ kind: 'gif', mode: 'build', look, quality: 'balanced' });
  assert.equal(spec.look, look);
  assert.equal(spec.quality, 'balanced');
  assert.equal(validateModelBuildPreview(spec), null);
}
assert.throws(() => modelPreview({ environment: 'studio' }), /Unknown preview field/);
for (const look of ['day', 'constructor', '', null])
  assert.throws(() => modelPreview({ look }), /Invalid look/);

// 2. Model mode = "build" SSOT negative boundary cases: rejected at declaration time.
assert.equal(isModelBuildCamera('back'), false);
assert.equal(isModelBuildCamera('bottom'), false);

const fixed = /fixed 640x360\/10fps/;
const camErr = /Build replay camera supports/;
const rejectedCases: readonly [Record<string, unknown>, RegExp][] = [
  [{ mode: 'build' }, /requires kind = "gif"/],
  [{ kind: 'still', mode: 'build' }, /requires kind = "gif"/],
  [{ kind: 'gif', mode: 'build', size: [800, 360] }, fixed],
  [{ kind: 'gif', mode: 'build', size: [640, 480] }, fixed],
  [{ kind: 'gif', mode: 'build', fps: 20 }, fixed],
  [{ kind: 'gif', mode: 'build', camera: 'back' }, camErr],
  [{ kind: 'gif', mode: 'build', camera: 'bottom' }, camErr],
  [{ kind: 'gif', mode: 'build', azimuth: 45 }, fixed],
  [{ kind: 'gif', mode: 'build', elevation: 20 }, fixed],
  [{ kind: 'gif', mode: 'build', background: 'transparent' }, fixed],
  [{ kind: 'gif', mode: 'build', zoom: 1.5 }, fixed],
  [{ kind: 'gif', mode: 'build', wireframe: true }, fixed],
  [{ kind: 'gif', mode: 'build', skeleton: true }, fixed],
  [{ kind: 'gif', mode: 'build', textures: false }, fixed],
  [{ kind: 'gif', mode: 'build', clip: 'idle' }, fixed],
  [{ kind: 'gif', mode: 'build', duration: 2 }, fixed],
  [{ kind: 'gif', mode: 'build', time: 0.5 }, fixed],
  [{ kind: 'gif', mode: 'build', texture: 'body' }, /does not support texture/],
];
for (const [props, pattern] of rejectedCases) {
  assert.throws(() => modelPreview(props), pattern);
  const { size, ...rest } = props;
  const err = validateModelBuildPreview(
    Array.isArray(size) ? { ...rest, width: size[0], height: size[1] } : rest,
  );
  assert.ok(err && pattern.test(err));
}

// 3. Generic interior props fail closed on removed variant and color fields; drapery color remains valid.
const interiorSource = (body: string) =>
  `ashfox 1\nstructure prop_check {\n  density = 2; seed = 1; size = (9b, 7b, 9b);\n  palette { stone = stone_bricks; oak = oak_planks; }\n  floor main { at = 0b; height = 5b; room hall { from = (1b, 1b); size = (7b, 7b); kind = tavern; floor = oak; interior { ${body} } } }\n}\n`;
assert.throws(
  () =>
    parseStructureSource(
      interiorSource('place t1 { asset = desk; variant = "rustic"; }'),
      'p.ashfox',
    ),
  /variant/,
);
assert.throws(
  () =>
    parseStructureSource(
      interiorSource('place t2 { asset = desk; color = "#8b4513"; }'),
      'p.ashfox',
    ),
  /color/,
);
assert.equal(
  parseStructureSource(
    interiorSource('drapery noren { on = north_wall; color = "#243b55"; }'),
    'p.ashfox',
  ).id,
  'prop_check',
);
console.log('model build preview SSOT and interior prop hard-cut tests ok');
