import { createHash } from 'node:crypto';
import { auditModel } from '../../src/audit/model/telemetrySum';
import { evaluateAssetQuality } from '../../src/audit/model/evaluate';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';
import { probes } from './nameprobes';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { capture } from './namecapture';
import { grip } from './namegrip';
import { buildChannelLookup, poseBonesAt } from '../../src/audit/model/poseObb';
import { isDeathCollapseClip, type deathPartition } from '../../src/animation/deathPin';
import type { AnimationClip } from '../../src/model/motion';
import type { CompiledModel } from '../../src/model/compiled';

type Capture = ReturnType<typeof capture>;
function deathRole(id: string, roles: ReturnType<typeof deathPartition>) {
  if (roles.isCore(id)) return 'core';
  if (roles.isWeapon(id)) return 'weapon';
  if (roles.isGear(id)) return 'gear';
  return 'support';
}
function deaths(
  model: CompiledModel,
  roles: ReturnType<typeof deathPartition> | undefined,
  clips: readonly AnimationClip[],
) {
  return Object.values(model.animations)
    .filter((c) => isDeathCollapseClip(c.purpose, c.loop))
    .map((clip) => {
      assert.ok(roles);
      const pose = poseBonesAt(model.scene.nodes, buildChannelLookup(clip), clip.durationSeconds);
      const joints = Array.from(pose, ([id, p]) => [
        id,
        deathRole(id, roles),
        p.pos,
        p.quat,
        p.linear,
      ]);
      const before = clips.find((c) => c.id === clip.id);
      assert.ok(before);
      const shifts = Object.values(clip.channels).filter(
        (c) => JSON.stringify(before.channels[c.id]?.keys) !== JSON.stringify(c.keys),
      );
      const changed = (property: 'rotation' | 'position') =>
        shifts.filter((c) => c.property === property).map((c) => c.targetNodeId);
      return {
        rule: clip.name,
        pin: changed('position'),
        sprawl: changed('rotation'),
        joints,
      };
    });
}

function reportNameRules({ products, rigs, surfaces, partitions }: Capture) {
  return products.map((product) => {
    assert.equal(product.kind, 'model');
    const { telemetry } = product;
    const model = auditModel(product);
    assert.ok(telemetry);
    const clips = rigs.get(model.name);
    assert.ok(clips);
    const materials = Object.keys(model.textures).map((id) => {
      const row = surfaces.get(id);
      assert.ok(row, id);
      return row;
    });
    const retarget = {
      rig: clips[0]?.rigName ?? null,
      rule: clips.some((c) => c.channels.length) ? 'proportionCorrection' : null,
      map: clips[0]?.map,
      corrections: clips
        .filter((c) => c.channels.length)
        .map(({ clip, channels }) => ({ clip, channels })),
    };
    return {
      asset: model.name,
      death: deaths(
        model,
        partitions.get(model.name),
        clips.map((c) => c.source),
      ),
      retarget,
      grip: grip(model, telemetry),
      materials,
    };
  });
}

const results = capture();
const rows = reportNameRules(results);
const example = results.products.find(
  (p) => p.kind === 'model' && p.model.name === 'goblinbipedskeleton',
);
assert.ok(example && example.kind === 'model');
assert.ok(rows.some((r) => r.death.some((c) => c.pin.length > 0)));
assert.ok(rows.some((r) => r.retarget.corrections.length > 0));
assert.ok(rows.some((r) => r.grip.frame));
const boundary = probes(auditModel(example));

const encode = (row: unknown) =>
  JSON.stringify(row, (_, v) => (typeof v === 'number' ? Number(v.toFixed(6)) : v));
// One JSON record per model. Round only at the comparison boundary to
// suppress cross-platform floating point noise in composed world transforms.
function verify(area: string, actual: readonly unknown[]) {
  const expected = fs
    .readFileSync(path.join(__dirname, area + '.golden'), 'utf8')
    .trimEnd()
    .split('\n');
  assert.equal(actual.length, expected.length, area);
  actual.forEach((row, i) => {
    const encoded = encode(row);
    if (encoded !== expected[i])
      assert.deepEqual(JSON.parse(encoded), JSON.parse(expected[i]!), area + ' row ' + (i + 1));
  });
}
for (const area of ['death', 'retarget', 'grip', 'materials'] as const) {
  verify(
    area,
    rows.map((row) => ({ asset: row.asset, [area]: row[area] })),
  );
}
verify('nameprobes', Object.entries(boundary));

function tramSnapshot(rename: (source: string) => string) {
  const { cfg, files } = loadSlicedShowcaseWorkspace({ models: ['clockwork_tram'] });
  const result = compileDirectoryWorkspace(
    rename(cfg),
    files.map(({ path, source }) => ({ path: rename(path), source: rename(source) })),
    loadStdLibsCached(),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0]!;
  assert.ok(product.kind === 'model');
  return {
    audit: evaluateAssetQuality(product),
    textures: Object.values(product.model.textures).map(({ pbr, raster }) =>
      createHash('sha256')
        .update(JSON.stringify([pbr, raster]))
        .digest('hex'),
    ),
  };
}
assert.deepEqual(
  tramSnapshot((s) => s.replaceAll('clockwork_tram', 'wooden_train').replace(/\bdeck\b/g, 'dock')),
  tramSnapshot((s) => s),
);
