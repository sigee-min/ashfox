'use strict';
import { createWaterFixture } from './support/configuration';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { parseGlbJson } from '../../../../packages/engine-core/tests/support/glb';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-observe-'));
void (async () => {
  try {
    // World observation settings parity: workspace, caller-only, conflict, multi-view, no leakage.
    const { waterSourcePath, writeWaterCfg, buildWater, readWaterOut } = createWaterFixture(
      temp,
      `  preview default { camera = perspective; at = (28, 18, 36); target = (0, 6, 0); size = (64, 48); }\n` +
        `  preview alt { camera = perspective; at = (-28, 18, 36); target = (0, 6, 0); size = (64, 48); }\n` +
        `  preview map { camera = top; size = (64, 48); }\n`,
    );
    const inspectWorldBundle = (
      manifestJson: string,
      chunkBytes: Uint8Array,
      horizonBytes: Uint8Array,
    ) => {
      const manifest = readWorldManifest(JSON.parse(manifestJson));
      const doc = parseGlbJson(chunkBytes);
      const hasFlora = Boolean(doc.nodes?.some((n) => n.extras?.ashfoxRole === 'flora_ground'));
      const terrainMat = doc.materials?.find((m) => m.name === 'world_voxel_terrain_pbr');
      const waterMat = doc.materials?.find((m) => m.extras?.ashfoxWater !== undefined);
      const hDoc = parseGlbJson(horizonBytes);
      const hWaterMat = hDoc.materials?.find((m) => m.extras?.ashfoxWater !== undefined);
      return {
        manifestFlowSpeed: manifest.waterFlowSpeed,
        hasFlora,
        aoStrength: terrainMat?.occlusionTexture?.strength,
        chunkFlowSpeed: waterMat?.extras?.ashfoxWater?.flowSpeed,
        horizonFlowSpeed: hWaterMat?.extras?.ashfoxWater?.flowSpeed,
      };
    };
    const obsCases = [
      {
        name: 'workspace',
        ws: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
        caller: undefined,
        views: ['default'] as const,
        buildArgs: [] as string[],
        expected: { hasFlora: false, aoStrength: 0, flowSpeed: 2.5 },
      },
      {
        name: 'caller-only',
        ws: undefined,
        caller: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
        views: ['default'] as const,
        buildArgs: [
          '--set',
          'world.floraDensity=0',
          '--set',
          'world.aoStrength=0',
          '--set',
          'water.flowSpeed=2.5',
        ],
        expected: { hasFlora: false, aoStrength: 0, flowSpeed: 2.5 },
      },
      {
        name: 'conflict-multiview',
        ws: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
        caller: { world: { floraDensity: 1 }, water: { flowSpeed: 0 } },
        views: ['default', 'alt', 'map'] as const,
        buildArgs: ['--set', 'world.floraDensity=1', '--set', 'water.flowSpeed=0'],
        expected: { hasFlora: true, aoStrength: 0, flowSpeed: 0 },
      },
      {
        name: 'no-overrides-after',
        ws: undefined,
        caller: undefined,
        views: ['default'] as const,
        buildArgs: [] as string[],
        expected: { hasFlora: true, aoStrength: 0.65, flowSpeed: 1 },
      },
    ] as const;
    for (const tc of obsCases) {
      writeWaterCfg(tc.ws);
      const builtRes = await buildWater([...tc.buildArgs]);
      assert.equal(builtRes.status, 0, `${tc.name}: ${JSON.stringify(builtRes.report)}`);
      const builtOut = readWaterOut(builtRes.report);
      const builtInfo = inspectWorldBundle(builtOut.manifestRaw, builtOut.chunk, builtOut.horizon);
      assert.equal(builtInfo.hasFlora, tc.expected.hasFlora, `${tc.name} build flora`);
      assert.equal(builtInfo.aoStrength, tc.expected.aoStrength, `${tc.name} build ao`);
      assert.equal(builtInfo.manifestFlowSpeed, tc.expected.flowSpeed, `${tc.name} build flow`);

      const prepared = await prepareObservation(sealObservation({ file: waterSourcePath }), {
        previewViews: tc.views,
        ...(tc.caller ? { settings: tc.caller } : {}),
      });
      assert.ok(prepared.worldView, `${tc.name} worldView`);
      assert.equal(prepared.worldView.bundles.has('map'), false, `${tc.name} top view bundle`);
      for (const view of tc.views) {
        if (view === 'map') continue;
        const bundle = prepared.worldView.bundles.get(view);
        assert.ok(bundle, `${tc.name}/${view} bundle`);
        const obsInfo = inspectWorldBundle(
          bundle.manifestJson,
          bundle.chunks[0]!.glbBytes,
          bundle.horizonGlbBytes,
        );
        assert.deepEqual(obsInfo, builtInfo, `${tc.name}/${view} matches build`);
        assert.equal(
          Buffer.compare(Buffer.from(bundle.chunks[0]!.glbBytes), builtOut.chunk),
          0,
          `${tc.name}/${view} chunk GLB bytes match build`,
        );
        assert.equal(bundle.manifestJson, builtOut.manifestRaw, `${tc.name}/${view} manifest`);
      }
    }

    console.log(
      'World observation settings parity: workspace, caller-only, conflict-multiview and no-overrides-after pass',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
