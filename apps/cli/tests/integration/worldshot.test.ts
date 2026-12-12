import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { buildPreviewView } from '../../src/observe/worldView';
import assert from 'node:assert/strict';
import { runInThisContext } from 'node:vm';
import * as THREE from 'three';
import type { AssetDeclarations, DeclaredPreviewSpec } from '@ashfox/engine-core';
import type { WorldObservationLook } from '@ashfox/render-core/observation/contract';
import type { ObservationStage } from '../../../../packages/render-core/src/worldLook';
import { bundleWorldRender, declaredWorldShot, renderShot } from './support/worldcapture';

const framing = {
  camera: 'perspective',
  position: [1, 2, 3],
  target: [4, 5, 6],
  fov: 52,
  width: 160,
  height: 100,
} as const;

// The source declaration now owns a resolved camera; retain the expected transport FOV separately.
const { fov: expectedFov, ...viewFraming } = framing;
const declaredFraming = {
  ...viewFraming,
  resolvedCamera: testCameraResolver().resolve('world_preview', 0, { fov: expectedFov }),
};

const cases: readonly {
  readonly preview: DeclaredPreviewSpec;
  readonly expectedLook: WorldObservationLook;
  readonly withoutLife: boolean;
  readonly atlasAudit: boolean;
  readonly withoutRain: boolean;
}[] = [
  {
    preview: { ...declaredFraming, name: 'npc_closeup', stage: 'noon' },
    expectedLook: { quality: 'high', weather: 'clear', wetness: 0, rain: 0 },
    withoutLife: true,
    atlasAudit: false,
    withoutRain: false,
  },
  {
    preview: { ...declaredFraming, name: 'night', stage: 'night' },
    expectedLook: { quality: 'high', weather: 'clear', wetness: 0, rain: 0 },
    withoutLife: false,
    atlasAudit: true,
    withoutRain: false,
  },
  {
    preview: {
      ...declaredFraming,
      name: 'wet',
      quality: 'balanced',
      stage: 'night',
      weather: 'rain',
      wetness: 0.8,
      rain: 0.65,
    },
    expectedLook: { quality: 'balanced', weather: 'rain', wetness: 0.8, rain: 0.65 },
    withoutLife: false,
    atlasAudit: false,
    withoutRain: true,
  },
];

const declarations: AssetDeclarations = {
  outputs: [{ format: 'glb' }],
  previews: cases.map(({ preview }) => preview),
};
const servers = { manifestUrl: 'https://example.invalid/world.json', structures: {} };
const png = Buffer.from('test frame');

/** The actual browser bundle must not capture render-only audit state in its life updater. */
const verifyBundledLifeUpdate = async (): Promise<void> => {
  const source = await bundleWorldRender();
  const observer = runInThisContext(`(() => { ${source}\nreturn WorldTextureTest; })()`) as {
    readonly ObservationStage: typeof ObservationStage;
  };
  const group = new THREE.Group();
  const calls: string[] = [];
  new observer.ObservationStage().apply(
    {
      setStage() {},
      resetStage: () => true,
      setEnabled: () => true,
      getSkyColor: () => new THREE.Color(),
      updateStill: () => {
        calls.push('atmosphere');
      },
    },
    undefined,
    undefined,
    cases[0]!.expectedLook,
    {
      group,
      agents: [],
      update: () => {
        calls.push('life');
      },
      reset() {},
      dispose() {},
    },
    new THREE.PerspectiveCamera(),
  );
  assert.deepEqual(calls, ['life', 'atmosphere']);
  assert.equal(group.visible, true);
};

// Model and structure lenses are recorded but their runtime adoption is later;
// projecting them into the world-only ViewOptions.fov would reject those previews.
for (const viewKind of ['model', 'structure'] as const) {
  const view = buildPreviewView({
    name: 'asset',
    resolvedCamera: testCameraResolver().resolve(viewKind, 0),
  });
  assert.equal(view.fov, undefined);
}

for (const { preview } of cases) assert.equal(buildPreviewView(preview).fov, expectedFov);

const run = async (): Promise<void> => {
  await verifyBundledLifeUpdate();
  for (const { preview, expectedLook, withoutLife, atlasAudit, withoutRain } of cases) {
    const shot = declaredWorldShot({ declarations }, preview.name);
    const frame = await renderShot(
      {
        evaluate: async (expression) => {
          // Inspect the exact serialized transport before it crosses into WebGL.
          const call =
            /^WorldTextureTest\.renderWorldObservation\((.*), (\d+), (\d+), (true|false), (true|false), (true|false)\)$/.exec(
              expression,
            );
          assert.ok(call);
          assert.deepEqual(JSON.parse(call[1]!), {
            ...servers,
            camPos: framing.position,
            lookAt: framing.target,
            fovDeg: framing.fov,
            stage: preview.stage,
            look: expectedLook,
          });
          assert.deepEqual(call.slice(2), [
            '160',
            '100',
            String(withoutLife),
            String(atlasAudit),
            String(withoutRain),
          ]);
          return { data: png.toString('base64'), quality: expectedLook.quality };
        },
      },
      { ...shot, withoutLife, withoutRain },
      servers,
      false,
      atlasAudit,
    );
    assert.deepEqual(frame, png);
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
