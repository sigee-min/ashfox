'use strict';
import { createWaterFixture } from './support/configuration';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-water-'));
void (async () => {
  try {
    // World water settings CLI integration: defaults, env, --set, precedence, zeroes, validation.
    const { writeWaterCfg, buildWater, readWaterOut } = createWaterFixture(temp);
    const built = async (args: string[] = [], env: Record<string, string> = {}) => {
      const res = await buildWater(args, env);
      assert.equal(res.status, 0, JSON.stringify(res.report));
      return readWaterOut(res.report);
    };

    writeWaterCfg();
    const plain = await built(['--no-cache']);
    assert.equal((await built(['--no-cache'])).generation, plain.generation);
    assert.deepEqual((await built(['--set', 'blocks.maxColors=3'])).water, plain.water);
    const clear = await built(['--set', 'water.clarity=0.7']);
    assert.ok(clear.water.length > 1 && clear.water.every((body) => body.clarity === 0.7));

    writeWaterCfg({ water: { clarity: 0.4, waveAmplitude: 2.0, foamStrength: 1.2 } });
    const stated = await built(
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
    );
    stated.water.forEach((body, i) => {
      assert.deepEqual(
        [body.clarity, body.waveAmplitudeM, body.refractionStrength, body.foamStrength],
        [0.4, 2.5, 1.4, 0],
        body.id,
      );
      assert.equal(body.causticStrength, 1.8);
      assert.equal(body.flowSpeedMps, plain.water[i]!.flowSpeedMps * 4);
      assert.equal(body.waveClock, 4);
    });

    for (const [args, env] of [
      [['--set', 'water.waveAmplitude=4'], {}],
      [[], { ASHFOX_WATER_CLARITY: '1.5' }],
    ] as const) {
      const bad = await buildWater([...args], env);
      assert.equal(bad.status, 2);
      assert.equal(bad.report.diagnostics[0].code, 'cli.settings');
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
