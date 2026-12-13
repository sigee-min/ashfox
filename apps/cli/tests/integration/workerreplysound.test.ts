import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  compileSoundRecipe,
  evaluateSoundQuality,
  formatSoundGateFailure,
} from '@ashfox/audio-core';
import type { ResolvedBuildEntry } from '../../../../packages/asset-build/src/node/bundleCache';
import { loadDomainBuildExecutor } from '../../../../packages/asset-build/src/node/domainEntries';
import type { PlannedEntry } from '../../../../packages/asset-build/src/node/entryPlan';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { resolveUncachedSoundBuilds } from '../../../../packages/asset-build/src/node/soundCompile';
import { prepareNodeSound } from '../../../../packages/asset-build/src/node/soundPlan';
import { createWorkerPool } from '../../../../packages/asset-build/src/node/workerPool';
import {
  assertTargetReply,
  digest,
  fixture,
  runReplyTest,
  target,
  type Probe,
} from './support/workerreply';

const BAD_SOUND = `ashfox 1
sound bare_beep {
  profile = ui;
  duration = 0.5s;
  seed = 1;
  voice sine : osc {
    waveform = sine;
    pitch = 440hz;
    gain { env = ad; attack = 10ms; peak = 0.8; }
  }
  seq s { step n { voice = sine; at = 0s; duration = 480ms; } }
  variants { a = 1; b = 2; }
  master { gain = -6db; peak = -3db; }
}`;

const plannedSound = (name: string, source: string): PlannedEntry => {
  const sourcePath = `${name}.ashfox`;
  const { files, configuration } = fixture(name, sourcePath, source);
  return {
    kind: 'sound',
    entry: { packageName: 'standalone', entryName: name },
    sourcePath,
    closurePaths: files.map((file) => file.path),
    files,
    subConfigJson: configuration,
    closureHash: '',
    preparedSound: prepareNodeSound(
      new Map(files.map((file) => [file.path, file])),
      sourcePath,
      name,
    ),
  };
};

const assertSoundReply = async (probe: Probe, entry: PlannedEntry, auditTarget: string | null) => {
  const resolvedRecipe = entry.preparedSound!.resolvedRecipe;
  const expected = compileSoundRecipe(resolvedRecipe, entry.sourcePath);
  const audit = evaluateSoundQuality(expected);
  const { value, report } = await probe.run({
    kind: 'build-sound',
    entryPath: entry.sourcePath,
    resolvedRecipe,
    auditTarget,
  });
  assert.equal(value.kind, 'build-sound');
  assertTargetReply(report, /\.wav$/);
  assert.equal(report.count, 2);
  assert.equal(value.sounds.length, 2);
  assert.deepEqual(
    value.sounds.map((s) => [s.variant, digest(s.wav)]),
    expected.map((s) => [s.variant, digest(s.wav)]),
  );
  assert.deepEqual(
    value.audit,
    auditTarget === null ? null : { targetName: auditTarget, passed: true },
  );
  return { expected, audit };
};

runReplyTest('worker sound replies and quality audit ok', async (probe) => {
  const source = fs.readFileSync(
    path.join(__dirname, '../../../../docs/showcase/assets/sounds/leaf_steps.ashfox'),
    'utf8',
  );
  const good = plannedSound('leaf_steps', source);
  const bad = plannedSound('bare_beep', BAD_SOUND);
  const first = await assertSoundReply(probe, good, 'primary');
  // A check-only synthesis does not enforce delivery quality, even for identical variants.
  const second = await assertSoundReply(probe, bad, null);
  assert.ok(first.audit.passed, formatSoundGateFailure('primary', first.audit));
  assert.ok(
    second.audit.hardGates.some((gate) => gate.id === 'variant_distinctness' && !gate.passed),
  );
  const pool = createWorkerPool(
    loadDomainBuildExecutor('sound').workerModulePath,
    2,
    undefined,
    1,
    true,
  );
  const post = mock.method(Worker.prototype, 'postMessage');
  const dispatched = () =>
    post.mock.calls.filter(
      ({ arguments: [message] }) => message != null && Object.hasOwn(message, 'payload'),
    );
  const cache = { enabled: false, directory: '', fingerprint: '' };
  const resolved = new Map<string, ResolvedBuildEntry>();
  const targets = new Map(
    [good, bad].map((entry) => [
      entrySelectorKey(entry.entry),
      [{ ...target, format: 'wav' as const }],
    ]),
  );
  try {
    await resolveUncachedSoundBuilds([good], targets, cache, resolved, pool);
    assert.equal(dispatched().length, 1, 'one synthesis request, no WAV audit roundtrip');
    const payload = dispatched()[0]!.arguments[0].payload;
    assert.equal(payload.kind, 'build-sound');
    assert.equal(payload.auditTarget, 'primary');
    assert.equal(Object.hasOwn(payload, 'sounds'), false);
    const result = resolved.get(entrySelectorKey(good.entry));
    assert.ok(result?.state === 'built' && result.productKind === 'sound');
    assert.deepEqual(
      result.sounds.map((s) => digest(s.wav)),
      first.expected.map((s) => digest(s.wav)),
    );
    post.mock.resetCalls();
    await resolveUncachedSoundBuilds([bad], new Map(), cache, resolved, pool);
    const check = resolved.get(entrySelectorKey(bad.entry));
    assert.ok(check?.state === 'checked' && check.productKind === 'sound');
    assert.equal(Object.hasOwn(check, 'metadata'), false);
    assert.equal(Object.hasOwn(check, 'targets'), false);
    assert.equal(Object.hasOwn(check, 'sounds'), false);
    resolved.delete(entrySelectorKey(bad.entry));
    post.mock.resetCalls();
    await assert.rejects(resolveUncachedSoundBuilds([bad], targets, cache, resolved, pool), {
      code: 'quality.gate',
      exitCode: 3,
      message: formatSoundGateFailure('primary', second.audit),
    });
    assert.equal(dispatched().length, 1, 'failed multi-variant audit needs only synthesis');
    assert.equal(resolved.has(entrySelectorKey(bad.entry)), false);
  } finally {
    post.mock.restore();
    await pool.close();
  }
});
