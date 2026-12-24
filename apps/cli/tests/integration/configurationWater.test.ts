'use strict';
import { createWaterFixture, waterSource } from './support/configuration';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as THREE from 'three';
import { mountAshfoxWorldWater } from '../../../../packages/library/sdk/three/adapters/v185';
import { parseGlbJson } from '../../../../packages/engine-core/tests/support/glb';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-water-'));
void (async () => {
  try {
    // World water settings CLI integration: defaults, env, --set, precedence, zeroes, validation, runtime mount.
    const { waterSourcePath, writeWaterCfg, buildWater, readWaterOut } = createWaterFixture(temp);

    writeWaterCfg();
    const defA = await buildWater([]);
    assert.equal(defA.status, 0, JSON.stringify(defA.report));
    const outA = readWaterOut(defA.report);
    const defB = await buildWater([]);
    assert.equal(defB.status, 0, JSON.stringify(defB.report));
    const outB = readWaterOut(defB.report);
    assert.equal(outA.manifestRaw, outB.manifestRaw);
    assert.equal(Buffer.compare(outA.horizon, outB.horizon), 0);
    assert.equal(Buffer.compare(outA.chunk, outB.chunk), 0);

    const blocksRes = await buildWater(['--set', 'blocks.maxColors=3'], {}, true);
    assert.equal(blocksRes.status, 0, JSON.stringify(blocksRes.report));
    const blocksOut = readWaterOut(blocksRes.report);
    assert.deepEqual(blocksOut.manifest.water, outA.manifest.water);
    assert.equal(blocksOut.manifest.waterFlowSpeed, outA.manifest.waterFlowSpeed);
    assert.equal(Buffer.compare(blocksOut.horizon, outA.horizon), 0);

    const riverId = outA.manifest.water!.find((w) => w.kind === 'stream' || w.kind === 'river')!.id;
    const eqDefault = await buildWater(['--set', 'water.clarity=0.7'], {}, true);
    assert.equal(eqDefault.status, 0, JSON.stringify(eqDefault.report));
    const eqRiver = readWaterOut(eqDefault.report).manifest.water!.find((w) => w.id === riverId)!;
    assert.equal(eqRiver.clarity, 0.7);

    fs.writeFileSync(waterSourcePath, waterSource(`  water ${riverId} { clarity = 0.25; }\n`));
    writeWaterCfg({ water: { clarity: 0.4, waveAmplitude: 2.0, foamStrength: 1.2 } });
    const precRes = await buildWater(
      [
        '--set',
        'water.foamStrength=0',
        '--set',
        'water.causticsStrength=1.8',
        '--set',
        'water.flowSpeed=4',
      ],
      {
        ASHFOX_WATER_WAVE_AMPLITUDE: '2.5',
        ASHFOX_WATER_FOAM_STRENGTH: '1.5',
        ASHFOX_WATER_REFRACTION: '1.4',
      },
      true,
    );
    assert.equal(precRes.status, 0, JSON.stringify(precRes.report));
    const precOut = readWaterOut(precRes.report);
    assert.equal(precOut.manifest.waterFlowSpeed, 4);
    const seaIdx = precOut.manifest.water!.findIndex((w) => w.id === 'sea');
    const riverIdx = precOut.manifest.water!.findIndex((w) => w.id === riverId);
    const sea = precOut.manifest.water![seaIdx]!;
    const river = precOut.manifest.water![riverIdx]!;
    assert.equal(sea.clarity, 0.4);
    assert.equal(river.clarity, 0.25);
    for (const body of [sea, river]) {
      assert.equal(body.waveAmplitudeM, 2.5);
      assert.equal(body.refractionStrength, 1.4);
      assert.equal(body.foamStrength, 0);
      assert.equal(body.causticStrength, 1.8);
    }
    const horizonDoc = parseGlbJson(precOut.horizon);
    const hPrims = horizonDoc.meshes!.find((m) => m.name === 'bay_horizon_water')!.primitives;
    const hMat = (idx: number) =>
      hPrims
        .map((p) => horizonDoc.materials![p.material ?? -1]!)
        .find((m) => m.extras?.ashfoxWater?.bodyIndex === idx)!;
    assert.equal(hMat(seaIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.87);
    assert.equal(hMat(riverIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.915);
    assert.equal(hMat(seaIdx).extras?.ashfoxWater?.flowSpeed, 4);
    const wRoot = new THREE.Group();
    wRoot.userData.worldMeta = precOut.manifest;
    const wMeshes: THREE.Mesh[] = [seaIdx, riverIdx].map((idx) => {
      const m = new THREE.MeshStandardMaterial({ name: 'world_water' });
      m.userData.ashfoxWater = hMat(idx).extras!.ashfoxWater;
      return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), m);
    });
    wRoot.add(...wMeshes);
    const mounted = mountAshfoxWorldWater(wRoot);
    const uSea = (wMeshes[0]!.material as THREE.ShaderMaterial).uniforms;
    const uRiver = (wMeshes[1]!.material as THREE.ShaderMaterial).uniforms;
    assert.equal(uSea.uMotionSpeed!.value, 4);
    assert.equal(uSea.uClarity!.value, 0.4);
    assert.equal(uRiver.uClarity!.value, 0.25);
    assert.equal(uSea.uWaveAmplitude!.value, 2.5);
    assert.equal(uSea.uRefraction!.value, 1.4);
    assert.equal(uSea.uFoamStrength!.value, 0);
    assert.equal(uSea.uCausticsStrength!.value, 1.8);
    mounted.dispose();

    for (const [args, env] of [
      [['--set', 'water.waveAmplitude=4'], {}],
      [[], { ASHFOX_WATER_CLARITY: '1.5' }],
    ] as const) {
      const bad = await buildWater([...args], env, true);
      assert.equal(bad.status, 2);
      assert.equal(bad.report.diagnostics[0].code, 'cli.settings');
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
