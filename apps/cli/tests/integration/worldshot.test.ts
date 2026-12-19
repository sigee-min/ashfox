import './groupedcamera';
import assert from 'node:assert/strict';
import { runInThisContext } from 'node:vm';
import * as THREE from 'three';
import { prepareWorldSnapshot } from '@ashfox/asset-build';
import { decodePngBytesRgba, readWorldManifest } from '@ashfox/engine-core';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import { buildWorldManifestJson } from '../../../../packages/engine-core/src/export/targets/gltf/world/worldChunk';
import { WORLD_WIRE_FIXTURE } from '../../../../packages/engine-core/tests/project/worldwirefix';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import type { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { renderWorldTopMedia } from '../../src/observe/operations';
import { sealObservation } from '../../src/observe/prepare';
import { buildPreviewView } from '../../src/observe/worldView';
import { writeWorldPreview } from './support/cameraPanel';
import { bundleWorldRender } from './support/worldcapture';

// 1. Browser bundle uses canonical SDK runtime with unified weather and life groups.
const verifyBundledLifeUpdate = async (): Promise<void> => {
  const source = await bundleWorldRender();
  assert.equal(source.includes('createRainStreaks'), false, 'no CPU rain in browser bundle');
  const observer = runInThisContext(`(() => { ${source}\nreturn WorldTextureTest; })()`) as {
    readonly createAshfoxRuntime: typeof createAshfoxRuntime;
  };
  const runtime = observer.createAshfoxRuntime({
    scene: new THREE.Scene(),
    loader: { loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never },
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
    });
    world.updateStill(new THREE.PerspectiveCamera(), 1);
    assert.ok(world.root.getObjectByName('ashfoxWorldLife')?.visible);
    assert.equal(world.root.getObjectByName('ashfoxWorldWeather'), world.weather?.group);
    assert.equal(world.root.getObjectByName('ashfoxWorldRain'), undefined);
  } finally {
    runtime.dispose();
  }
};

// 2. Resolved camera / exposure transport & manifest parity.
for (const viewKind of ['model', 'structure'] as const) {
  assert.equal(
    buildPreviewView({ name: 'asset', resolvedCamera: testCameraResolver().resolve(viewKind, 0) })
      .resolvedCamera?.viewKind,
    viewKind,
  );
}

{
  const source = `ashfox 1 world tidal_glass {
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
}`;
  const authored = source.replace(
    /}$/,
    `\nlook {preset = sunlit_voxel;}\ncamera { preset = fixed_exposure; ev_compensation = 0; }\npreview moon { look = moonlit_lantern; }\npreview lifted { look = moonlit_lantern; camera { ev_compensation = 0.25; } }\n}`,
  );
  const snapshot = sealObservation({ source: authored, name: 'tidal_glass.ashfox' });
  const plain = prepareWorldSnapshot(snapshot, undefined, { previewViews: ['moon', 'lifted'] });
  const json = buildWorldManifestJson(plain.world, [], false, []);
  const wire = readWorldManifest(JSON.parse(json));
  assert.equal(wire.cameraSpawn?.camera.exposure.targetEv, 0);
  assert.deepEqual(
    wire.previews?.map((p) => p.camera.exposure.targetEv),
    [0.6, 0.85],
  );
  const flagged = prepareWorldSnapshot(snapshot, undefined, {
    previewViews: ['moon', 'lifted'],
    controls: readRenderControls({ look: 'sunlit_voxel', cameraSet: ['ev=-0.5'] }),
  });
  assert.deepEqual(
    flagged.declarations.previews.map((p) => p.resolvedCamera?.exposure.targetEv),
    [-0.5, -0.5],
  );
  assert.equal(buildWorldManifestJson(flagged.world, [], false, []), json);

  const defaultView = (text: string, controls?: ReturnType<typeof readRenderControls>) =>
    prepareWorldSnapshot(sealObservation({ source: text, name: 'tidal_glass.ashfox' }), undefined, {
      previewViews: ['default'],
      controls,
    }).declarations.previews.find((p) => p.name === 'default')!;
  assert.equal(
    JSON.stringify(
      defaultView(
        source,
        readRenderControls({ cameraPreset: 'portrait_subject', quality: 'high' }),
      ),
    ),
    JSON.stringify(
      defaultView(
        writeWorldPreview(
          writeWorldPreview(source, 'default', 'preset', 'portrait_subject'),
          'default',
          'quality',
          'high',
        ),
      ),
    ),
  );
}

// 3. Top-down CPU map honors exposure compensation while preserving alpha.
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
    {
      previewViews: ['map', 'dim'],
    },
  );
  const capture = (name: string) =>
    Buffer.from(
      decodePngBytesRgba(
        renderWorldTopMedia(
          asset.world,
          buildPreviewView(asset.declarations.previews.find((p) => p.name === name)),
        ),
      )!.rgba,
    );
  const normal = capture('map');
  const dim = capture('dim');
  assert.notDeepEqual(normal, dim);
  assert.deepEqual(
    normal.filter((_, i) => i % 4 === 3),
    dim.filter((_, i) => i % 4 === 3),
  );
}

verifyBundledLifeUpdate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
