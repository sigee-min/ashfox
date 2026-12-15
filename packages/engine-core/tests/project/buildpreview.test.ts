import { createPresetLookResolver } from '../../src/compiler/look/resolve';
import { STD_LOOK_LIBRARY } from '../support/look';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';
import assert from 'node:assert/strict';
import {
  MODEL_BUILD_PREVIEW_CONTRACT,
  isModelBuildCamera,
  parseStructureSource,
  validateModelBuildPreview,
} from '../../src';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';

const resolveLook = createPresetLookResolver('hero.ashfox', (path) =>
  STD_LOOK_LIBRARY.get(virtualLibrarySpecifierFromPath(path) ?? ''),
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
  assert.equal(isModelBuildCamera(camera), true, `expected allowed build camera: ${camera}`);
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

const rejectedBuildCases: readonly {
  readonly label: string;
  readonly props: Record<string, unknown>;
  readonly pattern: RegExp;
}[] = [
  { label: 'omitted kind (still)', props: { mode: 'build' }, pattern: /requires kind = "gif"/ },
  {
    label: 'explicit still',
    props: { kind: 'still', mode: 'build' },
    pattern: /requires kind = "gif"/,
  },
  {
    label: 'width != 640',
    props: { kind: 'gif', mode: 'build', size: [800, 360] },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'height != 360',
    props: { kind: 'gif', mode: 'build', size: [640, 480] },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'fps != 10',
    props: { kind: 'gif', mode: 'build', fps: 20 },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'camera = back',
    props: { kind: 'gif', mode: 'build', camera: 'back' },
    pattern: /Build replay camera supports/,
  },
  {
    label: 'camera = bottom',
    props: { kind: 'gif', mode: 'build', camera: 'bottom' },
    pattern: /Build replay camera supports/,
  },
  {
    label: 'azimuth override',
    props: { kind: 'gif', mode: 'build', azimuth: 45 },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'elevation override',
    props: { kind: 'gif', mode: 'build', elevation: 20 },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'background != environment',
    props: { kind: 'gif', mode: 'build', background: 'transparent' },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'zoom != 1',
    props: { kind: 'gif', mode: 'build', zoom: 1.5 },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'wireframe = true',
    props: { kind: 'gif', mode: 'build', wireframe: true },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'skeleton = true',
    props: { kind: 'gif', mode: 'build', skeleton: true },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'textures = false',
    props: { kind: 'gif', mode: 'build', textures: false },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'clip override',
    props: { kind: 'gif', mode: 'build', clip: 'idle' },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'duration override',
    props: { kind: 'gif', mode: 'build', duration: 2 },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'nonzero time',
    props: { kind: 'gif', mode: 'build', time: 0.5 },
    pattern: /fixed 640x360\/10fps/,
  },
  {
    label: 'texture override',
    props: { kind: 'gif', mode: 'build', texture: 'body' },
    pattern: /does not support texture/,
  },
];

for (const { label, props, pattern } of rejectedBuildCases) {
  assert.throws(
    () => modelPreview(props),
    pattern,
    `declaration must reject build preview (${label})`,
  );
  const { size, ...rest } = props;
  const directErr = validateModelBuildPreview(
    Array.isArray(size) ? { ...rest, width: size[0], height: size[1] } : rest,
  );
  assert.ok(directErr && pattern.test(directErr), `direct SSOT must reject (${label})`);
}

// 3. Generic interior props fail closed on removed variant and color fields; drapery color remains valid.
const makeInteriorSource = (propBody: string): string => `ashfox 1
structure prop_check {
  density = 2;
  seed = 1;
  size = (9b, 7b, 9b);
  palette {
    stone = stone_bricks;
    oak = oak_planks;
  }
  floor main {
    at = 0b;
    height = 5b;
    room hall {
      from = (1b, 1b);
      size = (7b, 7b);
      kind = tavern;
      floor = oak;
      interior {
        ${propBody}
      }
    }
  }
}
`;

assert.throws(
  () =>
    parseStructureSource(
      makeInteriorSource('place t1 { asset = desk; variant = "rustic"; }'),
      'p.ashfox',
    ),
  /variant/,
  'generic interior prop must fail closed on removed variant field',
);
assert.throws(
  () =>
    parseStructureSource(
      makeInteriorSource('place t2 { asset = desk; color = "#8b4513"; }'),
      'p.ashfox',
    ),
  /color/,
  'generic interior prop must fail closed on removed color field',
);

const validDrapery = parseStructureSource(
  makeInteriorSource('drapery noren { on = north_wall; color = "#243b55"; }'),
  'p.ashfox',
);
assert.equal(validDrapery.id, 'prop_check');

console.log('model build preview SSOT and interior prop hard-cut tests ok');
