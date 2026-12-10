import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LifeWalker } from '../../../../../library/sdk/three/adapters/v185';
import type { WorldProduct } from '@ashfox/engine-core';
import type { prepare } from '../../../src/observe/prepare';
import { captureWorldFrames, declaredWorldShot, type WorldShot } from './worldcapture';
import { measureFrame, verifyNightGateBoundaries, verifyNightGrade } from './nightgrade';
import { verifyNpcCloseup, verifyNpcGateBoundaries } from './npcgrade';

const root = path.resolve(__dirname, '../../../../..');
const NPC_CLOSEUP = 'npc_closeup';
/** Measured night_neon baseline: 5790 leaf px; retain at least 60%. */
const MIN_STREET_TREE_LEAF_PX = 3500;

/** The render's first noon frame must actually contain the authored subject at its stop. */
const verifyCloseupStop = (world: WorldProduct, shot: WorldShot, id: string): void => {
  const life = world.worldState.life;
  assert.ok(life);
  const resident = life.residents.find((r) => r.id === id);
  assert.ok(resident, `${id} must be a compiled resident with a BAT archetype`);
  const walker = new LifeWalker(id, resident.trade, resident.loops);
  walker.step({ dt: 1, stage: 'noon', snap: true });
  assert.ok(
    walker.present && !['walk', 'sit'].includes(walker.activity),
    `${id} must be standing at a stop`,
  );
  const [x, y, z] = walker.position.toArray();
  const [cx, cy, cz] = shot.camPos;
  const [tx, ty, tz] = shot.lookAt;
  const distance = Math.hypot(cx - x, cy - y, cz - z);
  assert.ok(distance >= 3.5 && distance <= 5, `${id}: expected a 3.5–5m closeup`);
  assert.ok(
    Math.hypot(tx - x, tz - z) < 0.1 && Math.abs(ty - y - 0.95) < 0.1,
    `${id}: target the resident's torso`,
  );
  const facing =
    (Math.sin(walker.heading) * (cx - x) + Math.cos(walker.heading) * (cz - z)) /
    Math.hypot(cx - x, cz - z);
  // Authored showcase humanoids face north (-Z) before the runtime yaw is applied.
  assert.ok(facing < -0.65, `${id}: camera must face the authored resident`);
};

export const saveWorldCaptureArtifacts = (
  world: string,
  names: readonly string[],
  frames: readonly Buffer[],
): void => {
  assert.equal(frames.length, names.length);
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), `ashfox-${world}-`));
  frames.forEach((frame, i) => fs.writeFileSync(path.join(artifacts, `${names[i]}.png`), frame));
  console.log(`${world} capture evidence: ${artifacts}`);
};

interface CaptureGate {
  readonly world: string;
  readonly day: string;
  readonly night: string;
  readonly resident: string;
  readonly sameFraming: boolean;
}

const verifyStreetDistance = (shot: WorldShot, name: string): void => {
  const [cx, cy, cz] = shot.camPos;
  const [tx, ty, tz] = shot.lookAt;
  const distance = Math.hypot(cx - tx, cy - ty, cz - tz);
  assert.ok(distance >= 20 && distance <= 55, `${name}: expected a 20–55m street view`);
};

const planShots = (
  gate: CaptureGate,
  prepared: ReturnType<typeof prepare>,
): readonly WorldShot[] => {
  const dayShot = declaredWorldShot(prepared, gate.day);
  const nightShot = declaredWorldShot(prepared, gate.night);
  const closeup = declaredWorldShot(prepared, NPC_CLOSEUP);
  assert.equal(dayShot.stage, 'noon');
  assert.equal(nightShot.stage, 'night');
  assert.equal(closeup.stage, 'noon');
  verifyStreetDistance(nightShot, gate.night);
  if (gate.world === 'metro_crossing') {
    const alley = declaredWorldShot(prepared, 'back_alley');
    assert.equal(alley.stage, 'golden_hour');
    verifyStreetDistance(alley, 'back_alley');
  }
  if (gate.sameFraming) {
    assert.deepEqual(
      { ...nightShot, stage: 'noon' },
      dayShot,
      'plaza comparison must use identical framing',
    );
  }
  assert.equal(prepared.product?.kind, 'world');
  verifyCloseupStop(prepared.product.world, closeup, gate.resident);
  return [dayShot, nightShot, closeup, { ...closeup, withoutLife: true }];
};

/** Existing Metro neon and street-tree thresholds remain additive to the cross-world street gate. */
const verifyStreetMetrics = (world: string, day: Buffer, night: Buffer): void => {
  const dayMetrics = measureFrame(day);
  const nightMetrics = measureFrame(night);
  console.log(`${world} street metrics`, { day: dayMetrics, night: nightMetrics });
  verifyNightGrade(dayMetrics, nightMetrics, world);
  if (world === 'metro_crossing') {
    assert.ok(
      nightMetrics.neonPx > 120,
      `night_neon must contain saturated emissive neon/headlight pixels (got ${nightMetrics.neonPx})`,
    );
    assert.ok(
      nightMetrics.leafPx >= MIN_STREET_TREE_LEAF_PX,
      `night_neon street-tree crop must show the catalog urban_street_tree canopy (got ${nightMetrics.leafPx} leaf px)`,
    );
  }
};

/** One compile, actual WebGL frames, and an identical background control for the closeup. */
const testWorldCapture = async (gate: CaptureGate): Promise<void> => {
  verifyNightGateBoundaries();
  verifyNpcGateBoundaries();
  assert.doesNotMatch(
    fs.readFileSync(path.join(root, 'library/sdk/three/core/worldLifeCast.ts'), 'utf8'),
    /PERSON_BOXES/,
  );
  const { world, day, night } = gate;
  const source = path.join(root, 'showcase/assets/worlds', `${world}.ashfox`);
  const names = [day, night, NPC_CLOSEUP, 'npc_background'];
  // The existing life-shadow audit also counts real WebGL draw calls for 30 residents.
  const frames = await captureWorldFrames(source, (prepared) => planShots(gate, prepared), {
    lifeShadow: true,
  });
  saveWorldCaptureArtifacts(world, names, frames);
  const [dayFrame, nightFrame, closeup, background] = frames;
  assert.ok(dayFrame && nightFrame && closeup && background);
  for (const frame of frames) {
    assert.equal(frame.readUInt32BE(16), 960);
    assert.equal(frame.readUInt32BE(20), 600);
  }
  verifyStreetMetrics(world, dayFrame, nightFrame);
  verifyNpcCloseup(closeup, background, world);
};

export const testThornholdPlaza = (): Promise<void> =>
  testWorldCapture({
    world: 'thornhold_basin',
    day: 'plaza_day',
    night: 'plaza_night',
    resident: 'resident_thornhold_widow_cottage',
    sameFraming: true,
  });

export const testMetroNightCaptures = (): Promise<void> =>
  testWorldCapture({
    world: 'metro_crossing',
    day: 'day_avenue',
    night: 'night_neon',
    resident: 'resident_central_crossing_neon_ramen_shop',
    sameFraming: false,
  });
