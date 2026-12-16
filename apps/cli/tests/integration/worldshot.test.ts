import { writeWorldPreview } from './support/cameraPanel';
import { readWorldManifest } from '@ashfox/engine-core';
import { buildWorldManifestJson } from '../../../../packages/engine-core/src/export/targets/gltf/world/worldChunk';
import './groupedcamera';
import { renderWorldTopMedia } from '../../src/observe/operations';
import { prepareWorldSnapshot } from '@ashfox/asset-build';
import { sealObservation } from '../../src/observe/prepare';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import {
  assertShadowMask,
  assertShadowMotion,
} from '../../../../packages/render-core/tests/integration/support/shadowmask';
import { decodePngBytesRgba, encodeRgbaBufferPng } from '@ashfox/engine-core';
import { assertWorldPng, assertShowcaseFrame, captureSize } from './support/worldframe';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { presetLook } from '../../src/observe/studioLook';
import { buildPreviewView } from '../../src/observe/worldView';
import assert from 'node:assert/strict';
import { runInThisContext } from 'node:vm';
import * as THREE from 'three';
import type { AssetDeclarations, DeclaredPreviewSpec } from '@ashfox/engine-core';
import type { WorldObservationLook } from '@ashfox/render-core/observation/contract';
import type { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { WORLD_WIRE_FIXTURE } from '../../../../packages/engine-core/tests/project/worldwirefix';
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
  resolvedLook: presetLook('sunlit_voxel'),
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
const png = Buffer.from(
  encodeRgbaBufferPng(
    new Uint8Array(framing.width * framing.height * 4),
    framing.width,
    framing.height,
  ),
);

/** The actual browser bundle uses the canonical SDK runtime with one weather system and life group. */
const verifyBundledLifeUpdate = async (): Promise<void> => {
  const source = await bundleWorldRender();
  assert.equal(source.includes('createRainStreaks'), false, 'no CPU rain in browser bundle');
  const observer = runInThisContext(`(() => { ${source}\nreturn WorldTextureTest; })()`) as {
    readonly createAshfoxRuntime: typeof createAshfoxRuntime;
  };
  const scene = new THREE.Scene();
  const runtime = observer.createAshfoxRuntime({
    scene,
    loader: {
      loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never,
    },
  });
  try {
    const world = await runtime.loadWorld('bundled_probe', {
      manifest: {
        ...WORLD_WIRE_FIXTURE,
        id: 'bundled_probe',
        size: 64,
        chunkSize: 64,
        chunksPerAxis: 1,
        chunks: [{ cx: 0, cz: 0 }],
      } as never,
      streamSidecars: false,
      enableAtmosphere: true,
      enablePost: false,
    });
    const camera = new THREE.PerspectiveCamera();
    world.updateStill(camera, 1);
    const lifeGroup = world.root.getObjectByName('ashfoxWorldLife');
    const weatherGroup = world.root.getObjectByName('ashfoxWorldWeather');
    assert.ok(lifeGroup && lifeGroup.visible);
    assert.ok(weatherGroup && weatherGroup === world.weather?.group);
    assert.equal(world.root.getObjectByName('ashfoxWorldRain'), undefined);
  } finally {
    runtime.dispose();
  }
};

// Preserve the complete lens across the view boundary.
for (const viewKind of ['model', 'structure'] as const) {
  const view = buildPreviewView({
    name: 'asset',
    resolvedCamera: testCameraResolver().resolve(viewKind, 0),
  });
  assert.equal(view.resolvedCamera?.viewKind, viewKind);
}

for (const { preview } of cases)
  assert.equal(buildPreviewView(preview).resolvedCamera?.fov, expectedFov);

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
            resolvedCamera: preview.resolvedCamera,
            resolvedLook: preview.resolvedLook,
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
    assertWorldPng(frame, shot.width, shot.height, preview.name);
    assert.deepEqual(frame, png);
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

{
  const source = `ashfox 1 world tidal_glass {
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
}`;
  const authored = source.replace(
    /}$/,
    `
look {preset = sunlit_voxel;}
camera { preset = fixed_exposure; ev_compensation = 0; }
preview moon { look = moonlit_lantern; }
preview lifted { look = moonlit_lantern; camera { ev_compensation = 0.25; } }
}`,
  );
  const snapshot = sealObservation({ source: authored, name: 'tidal_glass.ashfox' });
  const capture = (controls?: ReturnType<typeof readRenderControls>) =>
    prepareWorldSnapshot(snapshot, undefined, { previewViews: ['moon', 'lifted'], controls });
  const plain = capture();
  const manifest = (asset: typeof plain) => buildWorldManifestJson(asset.world, [], false, []);
  const json = manifest(plain);
  const wire = readWorldManifest(JSON.parse(json));
  assert.ok(wire.cameraSpawn && wire.previews);
  assert.equal(wire.cameraSpawn.camera.exposure.targetEv, 0);
  assert.deepEqual(
    wire.previews.map((p) => p.camera.exposure.targetEv),
    [0.6, 0.85],
  );
  for (const p of wire.previews) {
    const view = buildPreviewView(plain.declarations.previews.find((v) => v.name === p.name));
    assert.equal(view.resolvedCamera?.exposure.mode, 'manual');
    assert.deepEqual(view.resolvedCamera, p.camera);
  }
  const flagged = capture(readRenderControls({ look: 'sunlit_voxel', cameraSet: ['ev=-0.5'] }));
  assert.deepEqual(
    flagged.declarations.previews.map((p) => p.resolvedCamera?.exposure.targetEv),
    [-0.5, -0.5],
  );
  assert.equal(manifest(flagged), json);
  const defaultView = (text: string, controls?: ReturnType<typeof readRenderControls>) => {
    const snapshot = sealObservation({ source: text, name: 'tidal_glass.ashfox' });
    return prepareWorldSnapshot(snapshot, undefined, {
      previewViews: ['default'],
      controls,
    }).declarations.previews.find((p) => p.name === 'default')!;
  };
  const implicit = defaultView(
    source,
    readRenderControls({ cameraPreset: 'portrait_subject', quality: 'high' }),
  );
  const explicit = defaultView(
    writeWorldPreview(
      writeWorldPreview(source, 'default', 'preset', 'portrait_subject'),
      'default',
      'quality',
      'high',
    ),
  );
  assert.equal(JSON.stringify(implicit), JSON.stringify(explicit));
}
const pair = [
  { ...declaredFraming, name: 'vista', width: 640, height: 400 },
  { ...declaredFraming, name: 'crossing', position: [6, 4, 2] as const, width: 400, height: 640 },
];
const shots = pair.map(({ name }) =>
  declaredWorldShot({ declarations: { ...declarations, previews: pair } }, name),
);
assert.notDeepEqual(shots[0]!.camPos, shots[1]!.camPos);
for (const [i, shot] of shots.entries()) {
  const bounded = captureSize(shot, 160);
  const [width, height] = i === 0 ? ([160, 100] as const) : ([100, 160] as const);
  assert.deepEqual(bounded, { ...shot, width, height });
  assert.equal(captureSize(shot), shot);
  const pixels = new Uint8Array(width * height * 4).fill(255);
  const encode = () => Buffer.from(encodeRgbaBufferPng(pixels, width, height));
  const blank = encode();
  assert.throws(() => assertShowcaseFrame(blank, bounded, 'uniform'), /blank/);
  pixels.fill(0, 0, 3);
  const frame = encode();
  assertShowcaseFrame(frame, bounded, 'contrast');
  assert.throws(
    () => assertShowcaseFrame(frame, { ...bounded, width: height }, 'wrong dimensions'),
    /wrong dimensions/,
  );
}

const lit = Uint8Array.of(1, 1, 1, 1, 0, 0, 0, 0);
const moved = Uint8Array.of(0, 0, 1, 1, 1, 1, 0, 0);
const edge = Uint8Array.of(0, 0, 1, 1, 1, 0, 0, 0);
assertShadowMask(lit, edge);
assertShadowMotion(lit, moved);
assert.throws(() => assertShadowMask(lit, moved), /differ/);
assert.throws(() => assertShadowMask(new Uint8Array(8), new Uint8Array(8)), /empty/);
assert.throws(() => assertShadowMotion(lit, edge), /absent/);

{
  const map = (ev: number) =>
    `preview map { camera = top; size = (96, 64); background = transparent; camera { ev_compensation = ${ev}; } }`;
  const source = `ashfox 1 world map_test {
 camera { fov = 35; focus = distance; }
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
 ${map(0)}
 ${map(-2).replace('preview map', 'preview dim')}
 }`;
  const asset = prepareWorldSnapshot(
    sealObservation({ source, name: 'map_test.ashfox' }),
    undefined,
    { previewViews: ['map', 'dim'] },
  );
  const capture = (name: string) => {
    const v = buildPreviewView(asset.declarations.previews.find((p) => p.name === name));
    assert.equal(v.resolvedCamera?.fov, 35);
    const image = decodePngBytesRgba(renderWorldTopMedia(asset.world, v))!;
    return Buffer.from(image.rgba);
  };
  const normal = capture('map'),
    dim = capture('dim');
  assert.notDeepEqual(normal, dim);
  assert.deepEqual(
    normal.filter((_, i) => i % 4 === 3),
    dim.filter((_, i) => i % 4 === 3),
  );
}
