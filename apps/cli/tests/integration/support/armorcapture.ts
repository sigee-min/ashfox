import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import {
  loadModelGlbScene,
  type ModelEquipmentInput,
  type ModelGlbMetaOptions,
} from '@ashfox/render-core';
import { readAshfoxArmorMeta } from '../../../../../library/sdk/three/v185/armor';
import { collectAnchors } from '../../../../../library/sdk/three/v185/helpers';
import { resolveRenderEquipment } from '../../../src/observe/equipment';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import { assertMountedPoseClearance, verifyFlushClearanceNegative } from './armorclearance';

interface CaptureRunResult {
  readonly status: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut?: boolean;
  readonly error?: string;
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

interface MountedSlotItem {
  readonly slot: string;
  readonly hostAnchor: THREE.Object3D;
  readonly pieceRoot: THREE.Object3D;
  readonly pieceMount: THREE.Object3D;
}

const collectMountedPieces = (
  root: THREE.Object3D,
  slots: Readonly<Record<string, string>>,
  expectedRig: string,
  expectedSetId: string,
): MountedSlotItem[] => {
  const hostAnchors = collectAnchors(root);
  return Object.keys(slots).map((slot) => {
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
    return { slot, hostAnchor, pieceRoot, pieceMount };
  });
};

const assertRigClipPoses = (
  handle: Awaited<ReturnType<typeof loadModelGlbScene>>,
  mounted: readonly MountedSlotItem[],
  expectedSetId: string,
  clipName: string,
): void => {
  let maxBoneDisplacement = 0;
  const basePos = new Map<string, THREE.Vector3>();
  for (const t of [0, 0.25, 0.5]) {
    handle.poseAt(clipName, t);
    handle.root.updateMatrixWorld(true);
    assertMountedPoseClearance(handle.gltfRoot, mounted, 0.35, `${expectedSetId}/${clipName}@${t}`);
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
  const handle = await loadModelGlbScene(prepared.document, {
    glbMeta,
    equipment,
  });
  try {
    const mounted = collectMountedPieces(handle.root, slots, expectedRig, expectedSetId);
    for (const clipName of clips) {
      assertRigClipPoses(handle, mounted, expectedSetId, clipName);
    }
  } finally {
    handle.dispose();
  }
  return writeEquipmentGlbs(equipment, outDir, expectedSetId);
};

const formatRunFailure = (result: CaptureRunResult): string => {
  const details: string[] = [];
  if (result.timedOut) details.push('timedOut=true');
  if (result.signal) details.push(`signal=${result.signal}`);
  if (result.error) details.push(`error=${result.error}`);
  const stderr = result.stderr.toString().trim();
  if (stderr) details.push(`stderr=${stderr}`);
  return details.join('; ') || 'no stderr output';
};

const assertRenderPng = (
  result: CaptureRunResult,
  width: number,
  height: number,
  label: string,
  png: AssertPng,
  countChromaticPixels: CountChroma,
): void => {
  assert.equal(result.status, 0, `${label} failed (${formatRunFailure(result)})`);
  png(result.stdout, width, height);
  assert.ok(
    countChromaticPixels(result.stdout, 30) > 1000,
    `${label} must render non-blank chromatic output`,
  );
};

const countDiffPixels = (equippedPng: Buffer, basePng: Buffer, minDelta = 24): number => {
  const eq = decodePngBytesRgba(equippedPng);
  const base = decodePngBytesRgba(basePng);
  assert.ok(eq && base, 'equipped and baseline PNGs must decode to RGBA');
  assert.equal(eq.width, base.width, 'equipped and baseline PNG width mismatch');
  assert.equal(eq.height, base.height, 'equipped and baseline PNG height mismatch');
  let changed = 0;
  for (let i = 0; i < eq.rgba.length; i += 4) {
    const delta = Math.max(
      Math.abs(eq.rgba[i]! - base.rgba[i]!),
      Math.abs(eq.rgba[i + 1]! - base.rgba[i + 1]!),
      Math.abs(eq.rgba[i + 2]! - base.rgba[i + 2]!),
      Math.abs(eq.rgba[i + 3]! - base.rgba[i + 3]!),
    );
    if (delta >= minDelta) changed += 1;
  }
  return changed;
};

interface CaptureViewSpec {
  readonly view: string;
  readonly width: number;
  readonly height: number;
  readonly minDiffPixels: number;
  readonly label: string;
}

const verifyEquippedViews = async (
  runAsync: RunCli,
  hostFile: string,
  equipFlags: readonly string[],
  views: readonly CaptureViewSpec[],
  png: AssertPng,
  countChromaticPixels: CountChroma,
): Promise<void> => {
  for (const v of views) {
    const [eq, base] = await Promise.all([
      runAsync(['render', hostFile, '--view', v.view, ...equipFlags]),
      runAsync(['render', hostFile, '--view', v.view]),
    ]);
    assertRenderPng(base, v.width, v.height, `${v.label} (unequipped)`, png, countChromaticPixels);
    assertRenderPng(eq, v.width, v.height, v.label, png, countChromaticPixels);
    const diff = countDiffPixels(eq.stdout, base.stdout);
    assert.ok(
      diff >= v.minDiffPixels,
      `${v.label} must show armor-dependent pixel diff vs unequipped view (${diff} < ${v.minDiffPixels})`,
    );
  }
};

const parseCaptureError = (stderr: Buffer, label: string): string => {
  const raw = stderr.toString('utf8').trim();
  assert.ok(raw.length > 0, `${label} must emit explicit error`);
  const payload = JSON.parse(raw) as {
    readonly ok?: unknown;
    readonly error?: { readonly code?: unknown; readonly message?: unknown };
  };
  assert.equal(payload.ok, false, `${label} stderr payload must report ok: false`);
  assert.equal(
    payload.error?.code,
    'capture.render',
    `${label} must fail in capture.render, got ${String(payload.error?.code)}`,
  );
  assert.equal(typeof payload.error?.message, 'string', `${label} must include error message`);
  const message = payload.error.message as string;
  if (!message.startsWith('{')) return message;
  const cdp = JSON.parse(message) as { readonly text?: unknown };
  return typeof cdp.text === 'string' ? cdp.text : message;
};

const assertFailClosed = (result: CaptureRunResult, label: string, expectedError: string): void => {
  assert.notEqual(result.status, 0, `${label} must fail closed`);
  assert.equal(result.stdout.length, 0, `${label} must emit no image bytes on error`);
  const message = parseCaptureError(result.stderr, label);
  assert.ok(
    message.includes(expectedError),
    `${label} expected "${expectedError}", got: ${message}`,
  );
};

const KNIGHT_CAPTURE_VIEWS: readonly CaptureViewSpec[] = [
  {
    view: 'turnaround',
    width: 1024,
    height: 1024,
    minDiffPixels: 2000,
    label: 'knight_plate turnaround',
  },
  {
    view: 'walk_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'knight_plate walk flipbook',
  },
  {
    view: 'attack_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'knight_plate attack flipbook',
  },
];

const BARDING_CAPTURE_VIEWS: readonly CaptureViewSpec[] = [
  {
    view: 'turnaround',
    width: 1024,
    height: 1024,
    minDiffPixels: 2000,
    label: 'war_barding turnaround',
  },
  {
    view: 'walk_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'war_barding walk flipbook',
  },
  {
    view: 'gallop_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'war_barding gallop flipbook',
  },
];

const verifyCrossRigNegatives = async (runAsync: RunCli): Promise<void> => {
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
  assertFailClosed(
    negSaddleOnHuman,
    'war_barding_saddle on sellsword_footman',
    'AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.',
  );
  assertFailClosed(
    negGauntletOnHorse,
    'knight_plate_gauntlet_l on war_horse',
    'AshfoxEquipError: Unknown socket "armor_hand_l": the rig declares no anchor or socket with that id.',
  );
  assertFailClosed(
    negChanfronOnHuman,
    'war_barding_chanfron on sellsword_footman',
    'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "QuadrupedRig", but host rig is "BipedRig".',
  );
  assertFailClosed(
    negHelmOnHorse,
    'knight_plate_helm on war_horse',
    'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "BipedRig", but host rig is "QuadrupedRig".',
  );
};

interface ArmorCaptureTools {
  readonly runAsync: RunCli;
  readonly png: AssertPng;
  readonly countChromaticPixels: CountChroma;
}

const withGlbDir = async (run: (glbDir: string) => Promise<void>): Promise<void> => {
  const glbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-armor-glbs-'));
  try {
    await run(glbDir);
  } finally {
    fs.rmSync(glbDir, { recursive: true, force: true });
  }
};

/** Renders `views` with the resolved armor set equipped (no rig tracking: that is the turnaround group's). */
const captureEquippedFlipbooks = async (
  tools: ArmorCaptureTools,
  hostFile: string,
  slots: Readonly<Record<string, string>>,
  setId: string,
  views: readonly CaptureViewSpec[],
): Promise<void> => {
  await withGlbDir(async (glbDir) => {
    const equipment = await resolveRenderEquipment(
      { file: hostFile, equipment: slots },
      CLI,
      new AbortController().signal,
    );
    assert.ok(equipment, `expected resolved equipment for ${setId}`);
    const glbs = writeEquipmentGlbs(equipment, glbDir, setId);
    const { runAsync, png, countChromaticPixels } = tools;
    await verifyEquippedViews(
      runAsync,
      hostFile,
      equipArgs(glbs),
      views,
      png,
      countChromaticPixels,
    );
  });
};

/** Capture group `knight`: knight plate rig tracking and turnaround, plus the flush-clearance negative. */
export const testKnightArmorCapture = async (tools: ArmorCaptureTools): Promise<void> => {
  verifyFlushClearanceNegative();
  await withGlbDir(async (glbDir) => {
    const knightGlbs = await verifyRigTracking(
      FOOTMAN,
      KNIGHT_PLATE_SLOTS,
      'BipedRig',
      'knight_plate',
      ['biped_walk', 'slash'],
      glbDir,
    );
    await verifyEquippedViews(
      tools.runAsync,
      FOOTMAN,
      equipArgs(knightGlbs),
      KNIGHT_CAPTURE_VIEWS.slice(0, 1),
      tools.png,
      tools.countChromaticPixels,
    );
  });
};

/** Capture group `knight-flipbook`: knight plate walk and attack flipbooks on the footman. */
export const testKnightFlipbookCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureEquippedFlipbooks(
    tools,
    FOOTMAN,
    KNIGHT_PLATE_SLOTS,
    'knight_plate',
    KNIGHT_CAPTURE_VIEWS.slice(1),
  );

/** Capture group `horse`: war barding rig tracking and turnaround, plus the cross-rig negatives. */
export const testBardingArmorCapture = async (tools: ArmorCaptureTools): Promise<void> => {
  await withGlbDir(async (glbDir) => {
    const bardingGlbs = await verifyRigTracking(
      WAR_HORSE,
      WAR_BARDING_SLOTS,
      'QuadrupedRig',
      'war_barding',
      ['quad_walk', 'quad_gallop'],
      glbDir,
    );
    await verifyEquippedViews(
      tools.runAsync,
      WAR_HORSE,
      equipArgs(bardingGlbs),
      BARDING_CAPTURE_VIEWS.slice(0, 1),
      tools.png,
      tools.countChromaticPixels,
    );
  });
  await verifyCrossRigNegatives(tools.runAsync);
};

/** Capture group `horse-flipbook`: war barding walk and gallop flipbooks on the war horse. */
export const testBardingFlipbookCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureEquippedFlipbooks(
    tools,
    WAR_HORSE,
    WAR_BARDING_SLOTS,
    'war_barding',
    BARDING_CAPTURE_VIEWS.slice(1),
  );
