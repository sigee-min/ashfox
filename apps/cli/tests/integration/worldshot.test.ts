import assert from 'node:assert/strict';
import { runInThisContext } from 'node:vm';
import * as THREE from 'three';
import type { AssetDeclarations, DeclaredPreviewSpec } from '@ashfox/engine-core';
import type { WorldObservationLook } from '@ashfox/render-core/observation/contract';
import type { updateObservationLife } from '../../../../packages/render-core/src/worldRender';
import { bundleWorldRender, declaredWorldShot, renderShot } from './support/worldcapture';

const framing = {
  camera: 'perspective',
  position: [1, 2, 3],
  target: [4, 5, 6],
  fov: 52,
  width: 160,
  height: 100,
} as const;

const cases: readonly {
  readonly preview: DeclaredPreviewSpec;
  readonly expectedLook: WorldObservationLook;
  readonly withoutLife: boolean;
}[] = [
  {
    preview: { ...framing, name: 'npc_closeup', stage: 'noon' },
    expectedLook: { weather: 'clear', wetness: 0, rain: 0, reflections: 'off' },
    withoutLife: true,
  },
  {
    preview: { ...framing, name: 'night', stage: 'night' },
    expectedLook: { weather: 'clear', wetness: 0, rain: 0, reflections: 'off' },
    withoutLife: false,
  },
  {
    preview: {
      ...framing,
      name: 'wet',
      stage: 'night',
      weather: 'rain',
      wetness: 0.8,
      rain: 0.65,
      reflections: 'puddle_env',
    },
    expectedLook: { weather: 'rain', wetness: 0.8, rain: 0.65, reflections: 'puddle_env' },
    withoutLife: false,
  },
];

const declarations: AssetDeclarations = {
  outputs: [{ format: 'glb' }],
  previews: cases.map(({ preview }) => preview),
};
const servers = { manifestUrl: 'https://example.invalid/world.json', structures: {} };
const png = Buffer.from('test frame');

/** The actual browser bundle must not capture render-only audit state in its life updater. */
const verifyBundledLifeUpdate = async (atlasAudit: boolean): Promise<void> => {
  const source = await bundleWorldRender(atlasAudit);
  const observer = runInThisContext(`(() => { ${source}\nreturn WorldTextureTest; })()`) as {
    readonly updateObservationLife: typeof updateObservationLife;
  };
  const group = new THREE.Group();
  const calls: string[] = [];
  observer.updateObservationLife(
    {
      setStage() {},
      setEnabled: () => true,
      getSkyColor: () => new THREE.Color(),
      update: () => {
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
      dispose() {},
    },
    new THREE.PerspectiveCamera(),
  );
  assert.deepEqual(calls, ['life', 'atmosphere']);
  assert.equal(group.visible, true);
};

const run = async (): Promise<void> => {
  await verifyBundledLifeUpdate(false);
  await verifyBundledLifeUpdate(true);
  for (const { preview, expectedLook, withoutLife } of cases) {
    const shot = declaredWorldShot({ declarations }, preview.name);
    const frame = await renderShot(
      {
        evaluate: async (expression) => {
          // Inspect the exact serialized transport before it crosses into WebGL.
          const call =
            /^WorldTextureTest\.renderWorldObservation\((.*), (\d+), (\d+), (true|false)\)$/.exec(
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
          assert.deepEqual(call.slice(2), ['160', '100', String(withoutLife)]);
          return { data: png.toString('base64') };
        },
      },
      { ...shot, withoutLife },
      servers,
      false,
    );
    assert.deepEqual(frame, png);
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
