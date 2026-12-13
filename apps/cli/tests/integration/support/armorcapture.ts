import { writeArmorFixture } from './armorfixture';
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
import {
  AshfoxEquipError,
  collectAnchors,
  readAshfoxArmorMeta,
} from '../../../../../packages/library/sdk/three/adapters/v185';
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

export const verifyRigTracking = async (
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

export const countDiffPixels = (equippedPng: Buffer, basePng: Buffer, minDelta = 24): number => {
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
    label: 'pair turnaround',
  },
  {
    view: 'walk_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'pair walk flipbook',
  },
  {
    view: 'reach_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'pair reach flipbook',
  },
];

const BARDING_CAPTURE_VIEWS: readonly CaptureViewSpec[] = [
  {
    view: 'turnaround',
    width: 1024,
    height: 1024,
    minDiffPixels: 2000,
    label: 'herd turnaround',
  },
  {
    view: 'walk_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'herd walk flipbook',
  },
  {
    view: 'gallop_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: 'herd gallop flipbook',
  },
];

export const verifyCrossRigNegatives = async (dir: string, runAsync?: RunCli): Promise<void> => {
  const { host: human, slots: biped } = writeArmorFixture(dir, 'BipedRig', 'pair');
  const { host: horse, slots: quad } = writeArmorFixture(dir, 'QuadrupedRig', 'herd');
  if (!runAsync) {
    // Both hosts declare armor_head. Reject the wrong rig during scene loading, before rendering.
    const mismatch = (error: unknown) =>
      error instanceof AshfoxEquipError && error.code === 'equip.rig-mismatch';
    await assert.rejects(
      verifyRigTracking(human, { armor_head: quad.armor_head! }, 'BipedRig', 'pair', [], dir),
      mismatch,
    );
    await assert.rejects(
      verifyRigTracking(horse, { armor_head: biped.armor_head! }, 'QuadrupedRig', 'herd', [], dir),
      mismatch,
    );
    return;
  }
  const [negSaddleOnHuman, negGauntletOnHorse, negChanfronOnHuman, negHelmOnHorse] =
    await Promise.all([
      runAsync(['render', human, '--equip', `armor_saddle=${quad.armor_saddle}`]),
      runAsync(['render', horse, '--equip', `armor_hand_l=${biped.armor_hand_l}`]),
      runAsync(['render', human, '--equip', `armor_head=${quad.armor_head}`]),
      runAsync(['render', horse, '--equip', `armor_head=${biped.armor_head}`]),
    ]);
  assertFailClosed(
    negSaddleOnHuman,
    'quad.armor_saddle on biped',
    'AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.',
  );
  assertFailClosed(
    negGauntletOnHorse,
    'biped.armor_hand_l on quadruped',
    'AshfoxEquipError: Unknown socket "armor_hand_l": the rig declares no anchor or socket with that id.',
  );
  assertFailClosed(
    negChanfronOnHuman,
    'quad.armor_head on biped',
    'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "QuadrupedRig", but host rig is "BipedRig".',
  );
  assertFailClosed(
    negHelmOnHorse,
    'biped.armor_head on quadruped',
    'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "BipedRig", but host rig is "QuadrupedRig".',
  );
};

interface ArmorCaptureTools {
  readonly runAsync: RunCli;
  readonly png: AssertPng;
  readonly countChromaticPixels: CountChroma;
}

export const withGlbDir = async (run: (glbDir: string) => Promise<void>): Promise<void> => {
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
  rig: 'BipedRig' | 'QuadrupedRig',
  setId: string,
  views: readonly CaptureViewSpec[],
): Promise<void> => {
  await withGlbDir(async (glbDir) => {
    const { host: hostFile, slots } = writeArmorFixture(glbDir, rig, setId);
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
    const { host: human, slots: biped } = writeArmorFixture(glbDir, 'BipedRig', 'pair');
    const knightGlbs = await verifyRigTracking(
      human,
      biped,
      'BipedRig',
      'pair',
      ['walk', 'reach'],
      glbDir,
    );
    await verifyEquippedViews(
      tools.runAsync,
      human,
      equipArgs(knightGlbs),
      KNIGHT_CAPTURE_VIEWS.slice(0, 1),
      tools.png,
      tools.countChromaticPixels,
    );
  });
};

/** Capture group `knight-flipbook`: knight plate walk and reach flipbooks on the footman. */
export const testKnightFlipbookCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureEquippedFlipbooks(tools, 'BipedRig', 'pair', KNIGHT_CAPTURE_VIEWS.slice(1));

/** Capture group `horse`: war barding rig tracking and turnaround, plus the cross-rig negatives. */
export const testBardingArmorCapture = async (tools: ArmorCaptureTools): Promise<void> => {
  await withGlbDir(async (glbDir) => {
    const { host: horse, slots: quad } = writeArmorFixture(glbDir, 'QuadrupedRig', 'herd');
    const bardingGlbs = await verifyRigTracking(
      horse,
      quad,
      'QuadrupedRig',
      'herd',
      ['walk', 'gallop'],
      glbDir,
    );
    await verifyEquippedViews(
      tools.runAsync,
      horse,
      equipArgs(bardingGlbs),
      BARDING_CAPTURE_VIEWS.slice(0, 1),
      tools.png,
      tools.countChromaticPixels,
    );
  });
  await withGlbDir((dir) => verifyCrossRigNegatives(dir, tools.runAsync));
};

/** Capture group `horse-flipbook`: war barding walk and gallop flipbooks on the war horse. */
export const testBardingFlipbookCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureEquippedFlipbooks(tools, 'QuadrupedRig', 'herd', BARDING_CAPTURE_VIEWS.slice(1));
