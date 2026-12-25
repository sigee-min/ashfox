import assert from 'node:assert/strict';
import { settingsBuild } from './support/standalone';
import { withTempDir } from './support/observecheck';

void withTempDir('ashfox-standalone-audit-', async (temp) => {
  const { writeWs, cliBuild } = settingsBuild(temp);
  // Layered audit precedence: workspace (fail) < env (pass) < --set (fail).
  writeWs({ audit: { maxGroundLuminanceSpread: 1.8 } });
  assert.equal(cliBuild([], { ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5' }).status, 0);
  assert.equal(
    cliBuild(['--set', 'audit.maxConfettiRatio=0'], {
      ASHFOX_AUDIT_MAX_GROUND_LUMINANCE_SPREAD: '2.5',
    }).status,
    3,
  );
});
