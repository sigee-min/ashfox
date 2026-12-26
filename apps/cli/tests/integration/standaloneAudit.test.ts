import assert from 'node:assert/strict';
import { settingsBuild } from './support/standalone';
import { withTempDir } from './support/observecheck';

void withTempDir('ashfox-standalone-audit-', async (temp) => {
  const { writeWs, cliBuild } = settingsBuild(temp);
  // Layered audit precedence: workspace (fail) < env (pass) < --set (fail).
  writeWs({ audit: { spriteColorLimit: 1 } });
  assert.equal(cliBuild([], { ASHFOX_AUDIT_SPRITE_COLOR_LIMIT: '64' }).status, 0);
  assert.equal(
    cliBuild(['--set', 'audit.spriteColorLimit=1'], {
      ASHFOX_AUDIT_SPRITE_COLOR_LIMIT: '64',
    }).status,
    3,
  );
});
