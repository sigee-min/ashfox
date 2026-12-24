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
    // Every build has its own directory, so that all of them run at once.
    const fixture = (settings?: Record<string, unknown>) => {
      const made = createWaterFixture(fs.mkdtempSync(path.join(temp, 'build-')));
      made.writeWaterCfg(settings);
      return made;
    };
    const built = async (
      args: string[],
      settings?: Record<string, unknown>,
      env: Record<string, string> = {},
    ) => {
      const { buildWater, readWaterOut } = fixture(settings);
      const res = await buildWater(args, env);
      assert.equal(res.status, 0, JSON.stringify(res.report));
      return readWaterOut(res.report);
    };

    const stating = { clarity: 0.4, waveAmplitude: 2.0, foamStrength: 1.2 };
    const [plain, again, coarse, clear, stated] = await Promise.all([
      built(['--no-cache']),
      built(['--no-cache']),
      built(['--set', 'blocks.maxColors=3']),
      built(['--set', 'water.clarity=0.7']),
      built(
        [
          '--set',
          'water.foamStrength=0',
          '--set',
          'water.causticsStrength=1.8',
          '--set',
          'water.flowSpeed=4',
        ],
        { water: stating },
        {
          ASHFOX_WATER_WAVE_AMPLITUDE: '2.5',
          ASHFOX_WATER_FOAM_STRENGTH: '1.5',
          ASHFOX_WATER_REFRACTION: '1.4',
        },
      ),
    ]);
    assert.equal(again.generation, plain.generation);
    assert.deepEqual(coarse.water, plain.water);
    assert.ok(clear.water.length > 1 && clear.water.every((body) => body.clarity === 0.7));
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
      const bad = await fixture({ water: stating }).buildWater([...args], env);
      assert.equal(bad.status, 2);
      assert.equal(bad.report.diagnostics[0].code, 'cli.settings');
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
