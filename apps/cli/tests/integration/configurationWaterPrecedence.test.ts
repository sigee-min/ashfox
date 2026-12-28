'use strict';
import { waterBuilds } from './support/configuration';
import assert from 'node:assert/strict';
import { withTempDir } from './support/observecheck';

void withTempDir('ashfox-config-water-set-', async (temp) => {
  const { built } = waterBuilds(temp);
  const stating = { clarity: 0.4, waveAmplitude: 2.0, foamStrength: 1.2 };
  const [plain, stated] = await Promise.all([
    built(['--no-cache']),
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
        ASHFOX_WATER_GOD_RAY_STRENGTH: '0.9',
        ASHFOX_WATER_REFRACTION: '1.4',
      },
    ),
  ]);
  stated.water.forEach((body, i) => {
    assert.deepEqual(
      [body.clarity, body.waveAmplitudeM, body.refractionStrength, body.foamStrength],
      [0.4, 2.5, 1.4, 0],
      body.id,
    );
    assert.equal(body.godRayStrength, 0.9);
    assert.equal(body.causticStrength, 1.8);
    assert.equal(body.flowSpeedMps, plain.water[i]!.flowSpeedMps * 4);
    assert.equal(body.waveClock, 4);
  });
});
