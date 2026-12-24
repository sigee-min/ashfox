'use strict';
import { waterBuilds } from './support/configuration';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-water-set-'));
void (async () => {
  try {
    // World water settings: --set over env over workspace over default, zeroes and refusals.
    const { run, built } = waterBuilds(temp);
    const stating = { clarity: 0.4, waveAmplitude: 2.0, foamStrength: 1.2 };
    const [plain, clear, stated] = await Promise.all([
      built(['--no-cache']),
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

    const refused = await Promise.all([
      run(['--set', 'water.waveAmplitude=4'], { water: stating }),
      run([], { water: stating }, { ASHFOX_WATER_CLARITY: '1.5' }),
    ]);
    for (const bad of refused) {
      assert.equal(bad.status, 2);
      assert.equal(bad.report.diagnostics[0].code, 'cli.settings');
    }
    console.log('water setting precedence test ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
