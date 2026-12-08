import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import {
  loadModelGlbScene,
  type ModelEquipmentInput,
  type ModelGlbMetaOptions,
} from '@ashfox/render-core';
import { readAshfoxArmorMeta } from '../../../../../library/sdk/three/v185/armor';
import { collectAnchors } from '../../../../../library/sdk/three/v185/helpers';
import { resolveRenderEquipment } from '../../../src/observe/equipment';
import { prepare, sealObservation } from '../../../src/observe/prepare';

interface CaptureRunResult {
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

type RunCli = (args: string[]) => Promise<CaptureRunResult>;
type AssertPng = (bytes: Buffer, width: number, height: number) => void;
type CountChroma = (bytes: Buffer, minChroma?: number) => number;

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
const ARMOR_DIR = path.join(REPO_ROOT, 'showcase/assets/models/armor');
const FOOTMAN = path.join(REPO_ROOT, 'showcase/assets/models/sellsword_footman.ashfox');
const WAR_HORSE = path.join(REPO_ROOT, 'showcase/assets/models/war_horse.ashfox');

const armorPath = (name: string): string => path.join(ARMOR_DIR, `${name}.ashfox`);

const KNIGHT_PLATE_SLOTS: Readonly<Record<string, string>> = {
  armor_head: armorPath('knight_plate_helm'),
  armor_chest: armorPath('knight_plate_cuirass'),
  armor_shoulder_l: armorPath('knight_plate_pauldron_l'),
  armor_shoulder_r: armorPath('knight_plate_pauldron_r'),
  armor_arm_l: armorPath('knight_plate_vambrace_l'),
  armor_arm_r: armorPath('knight_plate_vambrace_r'),
  armor_hand_l: armorPath('knight_plate_gauntlet_l'),
  armor_hand_r: armorPath('knight_plate_gauntlet_r'),
  armor_waist: armorPath('knight_plate_tassets'),
  armor_leg_l: armorPath('knight_plate_greave_l'),
  armor_leg_r: armorPath('knight_plate_greave_r'),
  armor_foot_l: armorPath('knight_plate_sabaton_l'),
  armor_foot_r: armorPath('knight_plate_sabaton_r'),
};

const WAR_BARDING_SLOTS: Readonly<Record<string, string>> = {
  armor_head: armorPath('war_barding_chanfron'),
  armor_neck: armorPath('war_barding_crinet'),
  armor_chest: armorPath('war_barding_peytral'),
  armor_torso: armorPath('war_barding_flanchard'),
  armor_saddle: armorPath('war_barding_saddle'),
  armor_leg_fl: armorPath('war_barding_leg_fl'),
  armor_leg_fr: armorPath('war_barding_leg_fr'),
  armor_leg_bl: armorPath('war_barding_leg_bl'),
  armor_leg_br: armorPath('war_barding_leg_br'),
};

const equipArgs = (slots: Readonly<Record<string, string>>): string[] =>
  Object.entries(slots).flatMap(([slot, file]) => ['--equip', `${slot}=${file}`]);

const assertWorldAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  const posA = new THREE.Vector3();
  const posB = new THREE.Vector3();
  const quatA = new THREE.Quaternion();
  const quatB = new THREE.Quaternion();
  a.getWorldPosition(posA);
  b.getWorldPosition(posB);
  a.getWorldQuaternion(quatA);
  b.getWorldQuaternion(quatB);
  assert.ok(posA.distanceTo(posB) < 1e-4, `${label}: position drift ${posA.distanceTo(posB)}`);
  assert.ok(Math.abs(quatA.dot(quatB)) > 0.9999, `${label}: quaternion drift`);
};

const writeEquipmentGlbs = (
  equipment: Readonly<Record<string, ModelEquipmentInput>>,
  outDir: string,
  prefix: string,
): Record<string, string> => {
  const paths: Record<string, string> = {};
  for (const [slot, item] of Object.entries(equipment)) {
    assert.ok(item.kind === 'glb', `${prefix}/${slot}: expected compiled GLB bytes`);
    const file = path.join(outDir, `${prefix}_${slot}.glb`);
    fs.writeFileSync(file, item.bytes);
    paths[slot] = file;
  }
  return paths;
};

const verifyRigTracking = async (
  hostFile: string,
  slots: Readonly<Record<string, string>>,
  expectedRig: string,
  expectedSetId: string,
  clips: readonly string[],
  outDir: string,
): Promise<Record<string, string>> => {
  const prepared = prepare(sealObservation({ file: hostFile }));
  assert.equal(prepared.product?.kind, 'model');
  if (prepared.product?.kind !== 'model' || !prepared.document) {
    throw new Error('expected model product');
  }
  const equipment = await resolveRenderEquipment(
    { file: hostFile, equipment: slots },
    CLI,
    new AbortController().signal,
  );
  assert.ok(equipment, `expected resolved equipment for ${expectedSetId}`);
  const glbMeta: ModelGlbMetaOptions = {
    hooks: prepared.product.hooks,
    rigContract: prepared.product.telemetry?.rigContract,
    rigSockets: prepared.product.telemetry?.rigSockets,
  };
  const handle = await loadModelGlbScene(prepared.document, { glbMeta, equipment });
  try {
    const hostAnchors = collectAnchors(handle.root);
    const mounted = Object.keys(slots).map((slot) => {
      const hostAnchor = hostAnchors[slot];
      assert.ok(hostAnchor, `missing host anchor for ${slot}`);
      const pieceRoot = hostAnchor.children[0];
      assert.ok(pieceRoot, `missing equipped armor child on ${slot}`);
      const pieceMount = collectAnchors(pieceRoot).mount;
      assert.ok(pieceMount, `missing anchor_mount on ${slot}`);
      const meta = readAshfoxArmorMeta(pieceRoot, undefined, slot);
      assert.ok(meta, `missing armor metadata on ${slot}`);
      assert.equal(meta.rig, expectedRig, `${slot}: rig mismatch`);
      assert.equal(meta.slot, slot, `${slot}: slot mismatch`);
      assert.equal(meta.setId, expectedSetId, `${slot}: setId mismatch`);
      assert.ok(meta.clearanceU >= 0.35, `${slot}: clearance_u ${meta.clearanceU} < 0.35`);
      assert.ok(meta.clearanceU >= 0.25, `${slot}: clearance_u ${meta.clearanceU} < 0.25`);
      return { slot, hostAnchor, pieceMount };
    });

    for (const clipName of clips) {
      let maxBoneDisplacement = 0;
      const basePos = new Map<string, THREE.Vector3>();
      for (const t of [0, 0.25, 0.5]) {
        handle.poseAt(clipName, t);
        handle.root.updateMatrixWorld(true);
        for (const item of mounted) {
          assertWorldAligned(
            item.hostAnchor,
            item.pieceMount,
            `${expectedSetId}/${clipName}@${t}/${item.slot}`,
          );
          const current = new THREE.Vector3();
          item.hostAnchor.getWorldPosition(current);
          const initial = basePos.get(item.slot);
          if (!initial) basePos.set(item.slot, current);
          else maxBoneDisplacement = Math.max(maxBoneDisplacement, current.distanceTo(initial));
        }
      }
      assert.ok(
        maxBoneDisplacement > 1e-3,
        `${expectedSetId}/${clipName}: driving bones must animate across t=0..0.5`,
      );
    }
  } finally {
    handle.dispose();
  }
  return writeEquipmentGlbs(equipment, outDir, expectedSetId);
};

const assertRenderPng = (
  result: CaptureRunResult,
  width: number,
  height: number,
  label: string,
  png: AssertPng,
  countChromaticPixels: CountChroma,
): void => {
  assert.equal(result.status, 0, `${label} failed: ${result.stderr.toString()}`);
  png(result.stdout, width, height);
  assert.ok(
    countChromaticPixels(result.stdout, 30) > 1000,
    `${label} must render non-blank chromatic output`,
  );
};

const assertFailClosed = (result: CaptureRunResult, label: string): void => {
  assert.notEqual(result.status, 0, `${label} must fail closed`);
  assert.equal(result.stdout.length, 0, `${label} must emit no image bytes on error`);
  assert.ok(result.stderr.toString().trim().length > 0, `${label} must emit explicit error`);
};

export const testFlagshipArmorCapture = async (
  runAsync: RunCli,
  png: AssertPng,
  countChromaticPixels: CountChroma,
): Promise<void> => {
  const glbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-armor-glbs-'));
  try {
    const knightGlbs = await verifyRigTracking(
      FOOTMAN,
      KNIGHT_PLATE_SLOTS,
      'BipedRig',
      'knight_plate',
      ['biped_walk', 'slash'],
      glbDir,
    );
    const bardingGlbs = await verifyRigTracking(
      WAR_HORSE,
      WAR_BARDING_SLOTS,
      'QuadrupedRig',
      'war_barding',
      ['quad_walk', 'quad_gallop'],
      glbDir,
    );

    const knightEquip = equipArgs(knightGlbs);
    const bardingEquip = equipArgs(bardingGlbs);

    const [knightTurnaround, knightWalk, knightAttack] = await Promise.all([
      runAsync(['render', FOOTMAN, '--view', 'turnaround', ...knightEquip]),
      runAsync(['render', FOOTMAN, '--view', 'walk_flipbook', ...knightEquip]),
      runAsync(['render', FOOTMAN, '--view', 'attack_flipbook', ...knightEquip]),
    ]);
    assertRenderPng(
      knightTurnaround,
      1024,
      1024,
      'knight_plate turnaround',
      png,
      countChromaticPixels,
    );
    assertRenderPng(knightWalk, 512, 512, 'knight_plate walk flipbook', png, countChromaticPixels);
    assertRenderPng(
      knightAttack,
      512,
      512,
      'knight_plate attack flipbook',
      png,
      countChromaticPixels,
    );

    const [bardingTurnaround, bardingWalk, bardingGallop] = await Promise.all([
      runAsync(['render', WAR_HORSE, '--view', 'turnaround', ...bardingEquip]),
      runAsync(['render', WAR_HORSE, '--view', 'walk_flipbook', ...bardingEquip]),
      runAsync(['render', WAR_HORSE, '--view', 'gallop_flipbook', ...bardingEquip]),
    ]);
    assertRenderPng(
      bardingTurnaround,
      1024,
      1024,
      'war_barding turnaround',
      png,
      countChromaticPixels,
    );
    assertRenderPng(bardingWalk, 512, 512, 'war_barding walk flipbook', png, countChromaticPixels);
    assertRenderPng(
      bardingGallop,
      512,
      512,
      'war_barding gallop flipbook',
      png,
      countChromaticPixels,
    );

    const [negSaddleOnHuman, negGauntletOnHorse, negChanfronOnHuman, negHelmOnHorse] =
      await Promise.all([
        runAsync(['render', FOOTMAN, '--equip', `armor_saddle=${armorPath('war_barding_saddle')}`]),
        runAsync([
          'render',
          WAR_HORSE,
          '--equip',
          `armor_hand_l=${armorPath('knight_plate_gauntlet_l')}`,
        ]),
        runAsync(['render', FOOTMAN, '--equip', `armor_head=${armorPath('war_barding_chanfron')}`]),
        runAsync(['render', WAR_HORSE, '--equip', `armor_head=${armorPath('knight_plate_helm')}`]),
      ]);
    assertFailClosed(negSaddleOnHuman, 'war_barding_saddle on sellsword_footman');
    assertFailClosed(negGauntletOnHorse, 'knight_plate_gauntlet_l on war_horse');
    assertFailClosed(negChanfronOnHuman, 'war_barding_chanfron on sellsword_footman');
    assertFailClosed(negHelmOnHorse, 'knight_plate_helm on war_horse');
  } finally {
    fs.rmSync(glbDir, { recursive: true, force: true });
  }
};
