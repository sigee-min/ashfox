'use strict';
import { waterBuilds } from './support/configuration';
import assert from 'node:assert/strict';
import { withTempDir } from './support/observecheck';

void withTempDir('ashfox-config-water-set-', async (temp) => {
  const { run, built } = waterBuilds(temp);
  const stating = { clarity: 0.4, waveAmplitude: 2.0, foamStrength: 1.2 };
  const clear = await built(['--set', 'water.clarity=0.7']);
  assert.ok(clear.water.length > 1 && clear.water.every((body) => body.clarity === 0.7));
  const refused = await Promise.all([
    run(['--set', 'water.waveAmplitude=4'], { water: stating }),
    run([], { water: stating }, { ASHFOX_WATER_CLARITY: '1.5' }),
  ]);
  for (const bad of refused) {
    assert.equal(bad.status, 2);
    assert.equal(bad.report.diagnostics[0].code, 'cli.settings');
  }
});
