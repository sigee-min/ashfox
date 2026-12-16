import { test, type TestContext } from 'node:test';
import { decodePngBytesRgba, encodeRgbaBufferPng } from '@ashfox/engine-core';
import { capture, load } from '../../../../packages/render-core/src/observation/browser';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { validateSinglePreview } from '../../../../packages/engine-core/src/project/directory/previewDecl';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';
import { isThreeMesh } from '../../../../packages/render-core/src/threeGuards';
import {
  createStudioEnvironment,
  glbLook,
  type StudioOptions,
} from '../../../../packages/render-core/src/viewportEnvironment';
import { mockRenderer } from '../../../../packages/engine-core/tests/support/csmrenderer';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import { getActiveWorldPostLook } from '../../../../packages/library/sdk/three/core/worldAtmo';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { DEFAULT_VIEW, readRenderControls } from '@ashfox/render-core/observation/contract';
import { runMediaCommand } from '../../src/observe/cli';
import { resolveValidatedPreviewView } from '../../src/observe/viewValidation';
import { captureStudio, presetLook } from '../../src/observe/studioLook';

import { studioSources, studioFixture, studioPresets } from './support/studiocapture';
import { prepare, sealObservation } from '../../src/observe/prepare';

for (const [name, source] of studioSources) {
  for (const preset of studioPresets) {
    const { product } = prepare(sealObservation(studioFixture(name, source, preset)));
    assert.ok(product?.kind === 'model' || product?.kind === 'structure');
    assert.equal(product.look.preset, preset);
  }
}
const noon = presetLook('sunlit_voxel');
const evening = presetLook('golden_hour');
const night = presetLook('moonlit_lantern');
const mist = { altitude: 22, density: 0.028 };
assert.deepEqual(noon.bounce.skyRgb, [0.4, 0.4, 0.4]);
assert.equal(noon.grade.contrast, 1);
assert.equal(noon.grade.saturation, 1);
const dry = atmosphereFromLook(noon);
assert.ok(!Object.hasOwn(dry, 'valleyMist'));
assert.deepEqual(atmosphereFromLook({ ...noon, valleyMist: mist }), {
  ...dry,
  valleyMist: mist,
});
assert.equal(dry.sunElevationDeg, noon.sun.elevationDeg);
assert.deepEqual(dry.skyBounceRgb, noon.bounce.skyRgb);
assert.equal(captureStudio(DEFAULT_VIEW, evening).look, evening);

assert.equal(captureStudio({ ...DEFAULT_VIEW, sheet: 'exterior' }, night).look, night);
assert.equal(captureStudio(DEFAULT_VIEW, noon).quality, 'high');
for (const kind of ['model', 'structure', 'vfx', 'world'] as const) {
  for (const look of studioPresets) {
    const controls = readRenderControls({ look, quality: 'balanced' });
    const preview = { name: 'sample', look, quality: 'balanced' } as const;
    const declared = resolveValidatedPreviewView(
      kind,
      { previews: [preview], outputs: [] },
      'sample',
      false,
    );
    const flagged = resolveValidatedPreviewView(
      kind,
      { previews: [{ name: 'sample', look: 'overcast_moody', quality: 'mobile' }], outputs: [] },
      'sample',
      false,
      controls,
    );
    assert.deepEqual(flagged, declared);
    const studio = captureStudio(flagged.view, evening);
    assert.equal(studio.look.preset, look);
    assert.equal(studio.quality, 'balanced');
  }
}
assert.throws(
  () =>
    glbLook({
      userData: { ashfox: { look: { ...noon, backdrop: 'neutral' } } },
    }),
  /unknown field/,
);

function checkBounce(scene: THREE.Scene, look: StudioOptions['look']) {
  const fill = scene.getObjectByProperty('isHemisphereLight', true);
  assert.ok(fill instanceof THREE.HemisphereLight);
  const sky = look.bounce.skyRgb;
  const peak = Math.max(...sky);
  assert.ok(Math.abs(fill.intensity - Math.PI * peak) < 1e-8);
  assert.deepEqual(
    fill.color.toArray(),
    sky.map((channel) => channel / peak),
  );
}

function inspectStudio(options: StudioOptions) {
  const scene = new THREE.Scene();
  const { renderer, targets } = mockRenderer(scene, 160, 120);
  const camera = new THREE.PerspectiveCamera(40, 4 / 3, 0.1, 100);
  const studio = createStudioEnvironment(renderer, scene, camera, options);
  const subject = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  scene.add(subject);
  studio.prepare(subject);
  studio.prepare(subject);
  assert.equal(
    subject.material.defines?.ASHFOX_CSM_PCSS !== undefined,
    LOOK_QUALITY_TIERS[options.quality].shadowFilter === 'pcss',
  );
  try {
    const environment = scene.environment;
    assert.ok(environment);
    const sky = scene.getObjectByName('ashfoxWorldSky');
    assert.ok(sky);
    assert.equal(sky.visible, options.backdrop === 'sky');
    const sun = scene.getObjectsByProperty('isDirectionalLight', true) as THREE.DirectionalLight[];
    assert.equal(sun.length, LOOK_QUALITY_TIERS[options.quality].csmCascades);
    const lighting = () =>
      sun.map((light) => {
        assert.ok(light.isDirectionalLight);
        return [light.intensity, ...light.color.toArray()];
      });
    const before = lighting();
    studio.setBackdrop('neutral');
    assert.equal(sky.visible, false);
    assert.equal(scene.environment, environment);
    assert.deepEqual(lighting(), before);
    const draw = renderer.render.bind(renderer);
    let graded = false;
    renderer.render = (object, view) => {
      if (object === scene) assert.equal(getActiveWorldPostLook(scene)?.receiverPass.value, false);
      const material = (object.children[0] as THREE.Mesh | undefined)?.material;
      if (material instanceof THREE.ShaderMaterial && material.name === 'AshfoxWorldGradeShader') {
        assert.equal(material.defines.ASHFOX_POST_COVERAGE, 1);
        assert.equal(material.defines.ASHFOX_POST_SSR, undefined);
        graded = true;
      }
      draw(object, view);
    };
    studio.render(camera);
    checkBounce(scene, options.look);
    assert.ok(graded);
    assert.ok(targets.size > 0);
    assert.deepEqual(getActiveWorldPostLook(scene)?.atmosphere, atmosphereFromLook(options.look));
    return before;
  } finally {
    studio.dispose();
    assert.equal(targets.size, 0);
    assert.equal(scene.environment, null);
    subject.removeFromParent();
    subject.geometry.dispose();
    subject.material.dispose();
    assert.equal(scene.children.length, 0);
  }
}

function checkStudio() {
  const bake = THREE.PMREMGenerator.prototype.fromCubemap;
  const update = THREE.CubeCamera.prototype.update;
  THREE.PMREMGenerator.prototype.fromCubemap = () => new THREE.WebGLRenderTarget(1, 1);
  THREE.CubeCamera.prototype.update = () => {};
  try {
    for (const quality of ['high', 'balanced'] as const) {
      const capture = { ...captureStudio(DEFAULT_VIEW, noon), quality };
      const dev = { look: noon, quality, backdrop: 'sky' } as const;
      const landing = {
        look: glbLook({ userData: { ashfox: { look: noon } } })!,
        quality,
        backdrop: 'neutral',
      } as const;
      const expected = inspectStudio(capture);
      assert.deepEqual(inspectStudio(dev), expected);
      assert.deepEqual(inspectStudio(landing), expected);
      assert.notDeepEqual(inspectStudio({ ...capture, look: night }), expected);
    }
  } finally {
    THREE.PMREMGenerator.prototype.fromCubemap = bake;
    THREE.CubeCamera.prototype.update = update;
  }
}
checkStudio();

const devSceneSrc = fs.readFileSync(
  path.resolve(__dirname, '../../../../packages/render-core/src/devViewer/state.ts'),
  'utf8',
);
assert.match(
  devSceneSrc,
  /mountModelContent[\s\S]*loadModelGlbScene\(doc,[\s\S]*preservePartNodes:\s*true/,
  'devViewer mountModelContent preserves part nodes for per-part userData.nodeId inspection',
);

async function checkRenderArguments(): Promise<void> {
  const render = (...args: string[]) =>
    runMediaCommand(
      ['render', 'test.ashfox', ...args],
      process.execPath,
      new AbortController().signal,
    );
  for (const flag of ['--look', '--quality']) {
    for (const bad of ['constructor', 'unknown', '', 'day'])
      await assert.rejects(render(flag, bad), /Invalid/);
    await assert.rejects(render(flag), /Missing/);
    await assert.rejects(render(flag, 'x', flag, 'y'), /Duplicate/);
  }
  const { parseWorldSource } =
    require('@ashfox/engine-core') as typeof import('@ashfox/engine-core');
  for (const [flag, value, field] of [
    ['--camera', 'unknown', 'preset = unknown'],
    ['--camera-set', 'unknown=5', 'unknown = 5'],
  ] as const) {
    let diagnostic = '';
    try {
      const world = parseWorldSource(
        'ashfox 1 world invalid { terrain { size = 64u; chunk_size = 64u; seed = 1; } region core { landform = continent; at = (0,0); radius = 24; elevation = 12; climate = temperate; } preview { camera { ' +
          field +
          '; } } }',
        'invalid.ashfox',
      );
      // Open preset references are checked at binding, after the field syntax.
      testCameraResolver().resolve('world_preview', 0, world.previews[0]!.camera);
    } catch (error) {
      diagnostic = (error as { diagnostics: { message: string }[] }).diagnostics[0]!.message;
    }
    assert.match(diagnostic, /camera/i);
    await assert.rejects(render(flag, value), { message: diagnostic });
  }
  for (const key of ['distance', 'max_coc_px', 'preset', 'ev_compensation', 'constructor']) {
    await assert.rejects(render('--camera-set', key + '=1'), /Unknown camera field/);
  }
  await assert.rejects(
    render('--camera-set', 'fov=51', '--camera-set', 'fov=45'),
    /Duplicate camera field/,
  );
  await assert.rejects(
    render(
      '--camera',
      'portrait_subject',
      '--camera-set',
      'aperture=2',
      '--camera-set',
      'ev=-1',
      '--camera-set',
      'focus=subject',
      '--camera-set',
      'fov=60',
      '--view',
      'a',
      '--view',
      'b',
    ),
    /Multiple --view/,
  );
  // Valid controls reach output validation before any source or browser is opened.
  for (const look of studioPresets)
    await assert.rejects(
      render('--look', look, '--quality', 'balanced', '--view', 'a', '--view', 'b'),
      /Multiple --view values require --output/,
    );
}

const runPartNodeCheck = async (): Promise<void> => {
  await checkRenderArguments();
  const doc = exportProject().document;
  for (const look of [noon, evening, night]) {
    const model = await loadModelGlbScene(doc, { glbMeta: { look } });
    try {
      assert.deepEqual(model.look, look);
    } finally {
      model.dispose();
    }
  }
  const partModel = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: false,
    showWireframe: false,
    preservePartNodes: true,
  });
  const partIds = partModel.selectable
    .filter((o): o is THREE.Mesh => isThreeMesh(o) && !o.userData.overlay)
    .map((m) => m.userData.nodeId)
    .filter((id): id is string => typeof id === 'string');
  assert.ok(partIds.length > 0, 'preservePartNodes assigns userData.nodeId to part meshes');
  for (const id of partIds) {
    const node = doc.scene.nodes[id];
    assert.ok(node && (node.kind === 'cube' || node.kind === 'plane'), `part id ${id} exists`);
  }
  partModel.dispose();
  console.log('studio rig parity tests passed');
};
void runPartNodeCheck();

for (const kind of ['model', 'structure', 'world', 'sprite', 'vfx', 'sound'] as const) {
  for (const sheet of [
    'inspect',
    'turnaround',
    'exterior',
    'interior',
    'cutaway',
    'flipbook',
  ] as const) {
    const declaration = () =>
      validateSinglePreview(
        kind,
        { name: 'sample', properties: { sheet } },
        new Set(),
        'test.ashfox',
      );
    const cli = () =>
      resolveValidatedPreviewView(
        kind,
        { outputs: [], previews: [{ name: 'sample', sheet }] },
        'sample',
        false,
      );
    const allowed =
      kind === 'structure' ||
      (kind !== 'world' &&
        (sheet === 'inspect' ||
          sheet === 'flipbook' ||
          (kind === 'model' && sheet === 'turnaround')));
    for (const check of [declaration, cli]) {
      if (allowed) assert.doesNotThrow(check, kind + ' ' + sheet);
      else assert.throws(check, /sheet/, kind + ' ' + sheet);
    }
  }
}

const canvasRecorder =
  (encodes: number[][], tiles: number[][]) => (width: number, height: number) => ({
    canvas: {
      width,
      height,
      toDataURL: (mime: string) => {
        assert.equal(mime, 'image/png');
        encodes.push([width, height]);
        const data = encodeRgbaBufferPng(new Uint8Array(width * height * 4), width, height);
        return 'data:image/png;base64,' + Buffer.from(data).toString('base64');
      },
    },
    context: {
      clearRect() {},
      fillRect() {},
      fillText() {},
      measureText: () => ({ width: 10 }),
      drawImage: (_: unknown, x: number, y: number) => tiles.push([x, y]),
    },
  });

const mockSurface = (t: TestContext) => {
  const surfaces: typeof import('../../../../packages/render-core/src/captureSurface') = require('../../../../packages/render-core/src/captureSurface');
  const paint: typeof import('../../../../packages/render-core/src/observation/modelRender') = require('../../../../packages/render-core/src/observation/modelRender');
  const glb: typeof import('../../../../packages/render-core/src/glbModel') = require('../../../../packages/render-core/src/glbModel');
  t.mock.getter(glb, 'compileModelGlbScene', () => async () => async () => ({
    root: new THREE.Group(),
    dispose() {},
  }));
  const encodes: number[][] = [],
    tiles: number[][] = [];
  let created = 0,
    disposed = 0;
  t.mock.getter(surfaces, 'createCaptureSurface', () => (size: object) => {
    created++;
    return { ...size, scene: new THREE.Scene() };
  });
  t.mock.getter(
    surfaces,
    'resetCaptureView',
    () => (surface: object, size: object) => Object.assign(surface, size),
  );
  t.mock.getter(surfaces, 'disposeCaptureSurface', () => () => {
    disposed++;
  });
  t.mock.getter(paint, 'createCanvas2d', () => canvasRecorder(encodes, tiles));
  t.mock.getter(paint, 'computeTargetFraming', () => () => ({}));
  t.mock.getter(paint, 'paintModelFrames', () => () => {});
  return { encodes, tiles, created: () => created, disposed: () => disposed };
};

test('model sheets compose every tile before a single output encode', async (t) => {
  const { encodes, tiles, created, disposed } = mockSurface(t);
  const studio = { look: presetLook('sunlit_voxel'), quality: 'high', backdrop: 'sky' } as const;
  load({ document: exportProject().document, studio });
  try {
    for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
      encodes.length = tiles.length = 0;
      const { mime, data } = await capture(
        { ...DEFAULT_VIEW, sheet, textures: false, width: 128, height: 96 },
        false,
      );
      assert.equal(created(), 1);
      assert.equal(mime, 'image/png');
      assert.deepEqual(encodes, [[128, 96]]);
      const image = decodePngBytesRgba(Buffer.from(data, 'base64'));
      assert.ok(image);
      assert.deepEqual([image.width, image.height], [128, 96]);
      const columns = sheet === 'flipbook' ? 4 : 2;
      assert.deepEqual(
        tiles,
        Array.from({ length: columns ** 2 }, (_, i) => [
          ((i % columns) * 128) / columns,
          (Math.floor(i / columns) * 96) / columns,
        ]),
      );
    }
  } finally {
    load({});
  }
  assert.equal(disposed(), 1);
});
