import { writeStreet, type Street } from './streets';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LifeWalker } from '../../../../../packages/library/sdk/three/adapters/v185';
import type { WorldProduct } from '@ashfox/engine-core';
import type { prepare } from '../../../src/observe/prepare';
import {
  auditLifeShadow,
  startWorldCapture,
  captureWorldFrames,
  declaredWorldShot,
  type SharedViews,
  type WorldShot,
} from './worldcapture';
import {
  measureFrame,
  verifyNightGateBoundaries,
  verifyNightGrade,
  verifyPlazaGrade,
} from './nightgrade';
import { verifyNpcCloseup, verifyNpcGateBoundaries } from './npcgrade';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-streets-'));
process.once('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
export const streetFile = (world: Street, chunkSize?: 32 | 64) =>
  writeStreet(temp, world, chunkSize);
const root = path.resolve(__dirname, '../../../../..');
const NPC_CLOSEUP = 'npc_closeup';
/** Minimum visible canopy area in the street crop. */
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
  // Fixture humanoids face north (-Z) before the runtime yaw is applied.
  assert.ok(facing < -0.65, `${id}: camera must face the authored resident`);
};

export const saveWorldCaptureArtifacts = (
  world: Street | 'coast' | 'alpine',
  names: readonly string[],
  frames: readonly Buffer[],
): void => {
  assert.equal(frames.length, names.length);
  const dir = process.env.ASHFOX_CAPTURE_EVIDENCE ?? os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const artifacts = fs.mkdtempSync(path.join(dir, `ashfox-${world}-`));
  frames.forEach((frame, i) => fs.writeFileSync(path.join(artifacts, `${names[i]}.png`), frame));
  console.log(`${world} capture evidence: ${artifacts}`);
};

interface CaptureGate {
  readonly world: Street;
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

const planStreetShots = (
  gate: CaptureGate,
  prepared: ReturnType<typeof prepare>,
): Readonly<Record<'day' | 'night', WorldShot>> => {
  const dayShot = declaredWorldShot(prepared, gate.day);
  const nightShot = declaredWorldShot(prepared, gate.night);
  assert.equal(dayShot.stage, 'noon');
  assert.equal(nightShot.stage, 'night');
  verifyStreetDistance(nightShot, gate.night);
  if (gate.world === 'transit') {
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
  return { day: dayShot, night: nightShot };
};

const planNpcShots = (
  gate: CaptureGate,
  prepared: ReturnType<typeof prepare>,
): readonly [WorldShot, WorldShot] => {
  const closeup = declaredWorldShot(prepared, NPC_CLOSEUP);
  assert.equal(closeup.stage, 'noon');
  assert.ok(prepared.worldView);
  verifyCloseupStop(prepared.worldView.world, closeup, gate.resident);
  return [closeup, { ...closeup, withoutLife: true }];
};

/** Existing Metro neon and street-tree thresholds remain additive to the cross-world street gate. */
export const verifyStreetMetrics = (world: Street, day: Buffer, night: Buffer): void => {
  const dayMetrics = measureFrame(day);
  const nightMetrics = measureFrame(night);
  console.log(`${world} street metrics`, {
    day: dayMetrics,
    night: nightMetrics,
  });
  verifyNightGrade(dayMetrics, nightMetrics, world);
  if (world === 'transit') {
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

interface CapturePair {
  readonly sharedViews?: SharedViews;
  readonly names: readonly [string, string];
  readonly plan: (prepared: ReturnType<typeof prepare>) => readonly [WorldShot, WorldShot];
  readonly verify: (first: Buffer, second: Buffer) => void;
}

const streetPair = (gate: CaptureGate): CapturePair => {
  verifyNightGateBoundaries();
  return {
    names: [gate.day, gate.night],
    plan: (prepared) => {
      const { day, night } = planStreetShots(gate, prepared);
      return [day, night];
    },
    verify: (day, night) => verifyStreetMetrics(gate.world, day, night),
  };
};

const npcPair = (gate: CaptureGate): CapturePair => {
  verifyNpcGateBoundaries();
  assert.doesNotMatch(
    fs.readFileSync(path.join(root, 'packages/library/sdk/three/core/worldLifeCast.ts'), 'utf8'),
    /PERSON_BOXES/,
  );
  return {
    // The no-life control changes visibility only. Both frames use the same camera and chunks.
    sharedViews: [NPC_CLOSEUP],
    names: [NPC_CLOSEUP, 'npc_background'],
    plan: (prepared) => planNpcShots(gate, prepared),
    verify: (closeup, background) => verifyNpcCloseup(closeup, background, gate.world),
  };
};

const captureGate = async (
  world: Street,
  names: readonly string[],
  plan: Parameters<typeof captureWorldFrames>[1],
  options: Parameters<typeof captureWorldFrames>[2],
): Promise<Buffer[]> => {
  const source = streetFile(world);
  const frames = await captureWorldFrames(source, plan, options);
  saveWorldCaptureArtifacts(world, names, frames);
  for (const frame of frames) {
    assert.equal(frame.readUInt32BE(16), 960);
    assert.equal(frame.readUInt32BE(20), 600);
  }
  return frames;
};

/** Each comparison pair shares one compiled world and real WebGL capture. */
const testWorldCapture = async (
  world: Street,
  pair: CapturePair,
  lifeShadow: boolean,
): Promise<void> => {
  const frames = await captureGate(world, pair.names, pair.plan, {
    lifeShadow,
    sharedViews: pair.sharedViews,
  });
  const [first, second] = frames;
  assert.ok(first && second);
  pair.verify(first, second);
};

const DISTRICT_GATE: CaptureGate = {
  world: 'district',
  day: 'plaza_day',
  night: 'plaza_night',
  resident: 'resident_millbank_lot_workshop',
  sameFraming: true,
};

const METRO_GATE: CaptureGate = {
  world: 'transit',
  day: 'day_avenue',
  night: 'night_neon',
  resident: 'resident_station_lot_11',
  sameFraming: false,
};

// The shadow audit only needs the manifest and resident sidecars. Run it once for District.
export const testDistrictLifeShadow = async (): Promise<void> => {
  const file = streetFile(DISTRICT_GATE.world);
  const capture = await startWorldCapture(file, [NPC_CLOSEUP]);
  try {
    await auditLifeShadow(capture.browser, capture.assets.manifestUrl);
  } finally {
    await capture.close();
  }
};

export const testDistrictPlaza = async (period: 'day' | 'night'): Promise<void> => {
  const gate = DISTRICT_GATE;
  verifyNightGateBoundaries();
  const [frame] = await captureGate(
    gate.world,
    [gate[period]],
    (prepared) => [planStreetShots(gate, prepared)[period]],
    { sharedViews: [gate.day, gate.night] },
  );
  assert.ok(frame);
  const metrics = measureFrame(frame);
  console.log(`${gate.world} ${period} street metrics`, metrics);
  verifyPlazaGrade(period, metrics);
};

export const testDistrictNpc = (): Promise<void> =>
  testWorldCapture(DISTRICT_GATE.world, npcPair(DISTRICT_GATE), false);

export const testMetroNightCaptures = (): Promise<void> =>
  testWorldCapture(METRO_GATE.world, streetPair(METRO_GATE), false);

export const testMetroNpc = (): Promise<void> =>
  testWorldCapture(METRO_GATE.world, npcPair(METRO_GATE), true);
