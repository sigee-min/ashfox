import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { loadModelGlbScene, type ModelEquipmentInput } from '@ashfox/render-core';
import {
  AshfoxEquipError,
  collectAnchors,
  readAshfoxArmorMeta,
} from '../../../../../packages/library/sdk/three/adapters/v185';
import { resolveRenderEquipment } from '../../../src/observe/equipment';
import { prepare, sealObservation } from '../../../src/observe/prepare';
import { assertMountedPoseClearance, verifyFlushClearanceNegative } from './armorclearance';
import { writeArmorFixture } from './armorfixture';
import { CLI_BIN, withTempDir } from './observecheck';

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
interface CaptureViewSpec {
  readonly view: string;
  readonly width: number;
  readonly height: number;
  readonly minDiffPixels: number;
  readonly label: string;
}
interface ArmorCaptureTools {
  readonly runAsync: RunCli;
  readonly png: AssertPng;
  readonly countChromaticPixels: CountChroma;
}
interface MountedSlotItem {
  readonly slot: string;
  readonly hostAnchor: THREE.Object3D;
  readonly pieceRoot: THREE.Object3D;
  readonly pieceMount: THREE.Object3D;
}

const equipArgs = (slots: Readonly<Record<string, string>>): string[] =>
  Object.entries(slots).flatMap(([slot, file]) => ['--equip', `${slot}=${file}`]);

const assertWorldAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  const posA = a.getWorldPosition(new THREE.Vector3());
  const posB = b.getWorldPosition(new THREE.Vector3());
  const quatA = a.getWorldQuaternion(new THREE.Quaternion());
  const quatB = b.getWorldQuaternion(new THREE.Quaternion());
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

const collectMountedPieces = (
  root: THREE.Object3D,
  slots: Readonly<Record<string, string>>,
  expectedRig: string,
  expectedSetId: string,
): MountedSlotItem[] => {
  const hostAnchors = collectAnchors(root);
  return Object.keys(slots).map((slot) => {
    const hostAnchor = hostAnchors[slot];
    const pieceRoot = hostAnchor?.children[0];
    const pieceMount = pieceRoot ? collectAnchors(pieceRoot).mount : undefined;
    assert.ok(hostAnchor && pieceRoot && pieceMount, `missing mounted piece/anchor for ${slot}`);
    const meta = readAshfoxArmorMeta(pieceRoot, undefined, slot);
    assert.ok(
      meta && meta.rig === expectedRig && meta.slot === slot && meta.setId === expectedSetId,
    );
    assert.ok(meta.clearanceU >= 0.35, `${slot}: clearance_u ${meta.clearanceU} < 0.35`);
    return { slot, hostAnchor, pieceRoot, pieceMount };
  });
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
  assert.ok(prepared.product?.kind === 'model' && prepared.document, 'expected model product');
  const equipment = await resolveRenderEquipment(
    { file: hostFile, equipment: slots },
    CLI_BIN,
    new AbortController().signal,
  );
  assert.ok(equipment, `expected resolved equipment for ${expectedSetId}`);
  const handle = await loadModelGlbScene(prepared.document, {
    glbMeta: {
      hooks: prepared.product.hooks,
      rigContract: prepared.product.telemetry?.rigContract,
      rigSockets: prepared.product.telemetry?.rigSockets,
    },
    equipment,
  });
  try {
    const mounted = collectMountedPieces(handle.root, slots, expectedRig, expectedSetId);
    for (const clipName of clips) {
      let maxDisp = 0;
      const basePos = new Map<string, THREE.Vector3>();
      for (const t of [0, 0.25, 0.5]) {
        handle.poseAt(clipName, t);
        handle.root.updateMatrixWorld(true);
        assertMountedPoseClearance(
          handle.gltfRoot,
          mounted,
          0.35,
          `${expectedSetId}/${clipName}@${t}`,
        );
        for (const item of mounted) {
          assertWorldAligned(
            item.hostAnchor,
            item.pieceMount,
            `${expectedSetId}/${clipName}@${t}/${item.slot}`,
          );
          const cur = item.hostAnchor.getWorldPosition(new THREE.Vector3());
          const init = basePos.get(item.slot);
          if (!init) basePos.set(item.slot, cur);
          else maxDisp = Math.max(maxDisp, cur.distanceTo(init));
        }
      }
      assert.ok(
        maxDisp > 1e-3,
        `${expectedSetId}/${clipName}: driving bones must animate across t=0..0.5`,
      );
    }
  } finally {
    handle.dispose();
  }
  return writeEquipmentGlbs(equipment, outDir, expectedSetId);
};

export const countDiffPixels = (equippedPng: Buffer, basePng: Buffer, minDelta = 24): number => {
  const eq = decodePngBytesRgba(equippedPng);
  const base = decodePngBytesRgba(basePng);
  assert.ok(eq && base && eq.width === base.width && eq.height === base.height);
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

const assertRenderPng = (
  result: CaptureRunResult,
  width: number,
  height: number,
  label: string,
  tools: ArmorCaptureTools,
): void => {
  const details = [
    result.timedOut && 'timedOut=true',
    result.signal && `signal=${result.signal}`,
    result.error && `error=${result.error}`,
    result.stderr.toString().trim() && `stderr=${result.stderr.toString().trim()}`,
  ]
    .filter(Boolean)
    .join('; ');
  assert.equal(result.status, 0, `${label} failed (${details || 'no stderr output'})`);
  tools.png(result.stdout, width, height);
  assert.ok(
    tools.countChromaticPixels(result.stdout, 30) > 1000,
    `${label} must render non-blank chromatic output`,
  );
};

const verifyEquippedViews = async (
  tools: ArmorCaptureTools,
  hostFile: string,
  equipFlags: readonly string[],
  views: readonly CaptureViewSpec[],
): Promise<void> => {
  for (const v of views) {
    const [eq, base] = await Promise.all([
      tools.runAsync(['render', hostFile, '--view', v.view, ...equipFlags]),
      tools.runAsync(['render', hostFile, '--view', v.view]),
    ]);
    assertRenderPng(base, v.width, v.height, `${v.label} (unequipped)`, tools);
    assertRenderPng(eq, v.width, v.height, v.label, tools);
    const diff = countDiffPixels(eq.stdout, base.stdout);
    assert.ok(diff >= v.minDiffPixels, `${v.label} pixel diff ${diff} < ${v.minDiffPixels}`);
  }
};

const assertFailClosed = (result: CaptureRunResult, label: string, expectedError: string): void => {
  assert.notEqual(result.status, 0, `${label} must fail closed`);
  assert.equal(result.stdout.length, 0, `${label} must emit no image bytes on error`);
  const raw = result.stderr.toString('utf8').trim();
  assert.ok(raw.length > 0, `${label} must emit explicit error`);
  const payload = JSON.parse(raw) as {
    readonly ok?: unknown;
    readonly error?: { readonly code?: unknown; readonly message?: unknown };
  };
  assert.equal(payload.ok, false, `${label} stderr payload must report ok: false`);
  assert.equal(payload.error?.code, 'capture.render');
  assert.equal(typeof payload.error?.message, 'string');
  const rawMsg = payload.error!.message as string;
  const msg = rawMsg.startsWith('{')
    ? (((JSON.parse(rawMsg) as { readonly text?: unknown }).text as string) ?? rawMsg)
    : rawMsg;
  assert.ok(msg.includes(expectedError), `${label} expected "${expectedError}", got: ${msg}`);
};

const captureViews = (prefix: string, secondClip: string): readonly CaptureViewSpec[] => [
  {
    view: 'turnaround',
    width: 1024,
    height: 1024,
    minDiffPixels: 2000,
    label: `${prefix} turnaround`,
  },
  {
    view: 'walk_flipbook',
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: `${prefix} walk flipbook`,
  },
  {
    view: `${secondClip}_flipbook`,
    width: 512,
    height: 512,
    minDiffPixels: 500,
    label: `${prefix} ${secondClip} flipbook`,
  },
];
const KNIGHT_CAPTURE_VIEWS = captureViews('pair', 'reach');
const BARDING_CAPTURE_VIEWS = captureViews('herd', 'gallop');

export const verifyCrossRigNegatives = async (dir: string, runAsync?: RunCli): Promise<void> => {
  const { host: human, slots: biped } = writeArmorFixture(dir, 'BipedRig', 'pair');
  const { host: horse, slots: quad } = writeArmorFixture(dir, 'QuadrupedRig', 'herd');
  if (!runAsync) {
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
  const cases = [
    [
      human,
      `armor_saddle=${quad.armor_saddle}`,
      'quad.armor_saddle on biped',
      'AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.',
    ],
    [
      horse,
      `armor_hand_l=${biped.armor_hand_l}`,
      'biped.armor_hand_l on quadruped',
      'AshfoxEquipError: Unknown socket "armor_hand_l": the rig declares no anchor or socket with that id.',
    ],
    [
      human,
      `armor_head=${quad.armor_head}`,
      'quad.armor_head on biped',
      'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "QuadrupedRig", but host rig is "BipedRig".',
    ],
    [
      horse,
      `armor_head=${biped.armor_head}`,
      'biped.armor_head on quadruped',
      'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "BipedRig", but host rig is "QuadrupedRig".',
    ],
  ] as const;
  const results = await Promise.all(
    cases.map(([host, equip]) => runAsync(['render', host, '--equip', equip])),
  );
  cases.forEach(([, , label, expected], i) => assertFailClosed(results[i]!, label, expected));
};

export const withGlbDir = (run: (glbDir: string) => Promise<void>): Promise<void> =>
  withTempDir('ashfox-armor-glbs-', run);

const captureArmorSet = async (
  tools: ArmorCaptureTools,
  rig: 'BipedRig' | 'QuadrupedRig',
  setId: string,
  views: readonly CaptureViewSpec[],
  clips?: readonly string[],
): Promise<void> =>
  withGlbDir(async (glbDir) => {
    const { host, slots } = writeArmorFixture(glbDir, rig, setId);
    const glbs = clips
      ? await verifyRigTracking(host, slots, rig, setId, clips, glbDir)
      : writeEquipmentGlbs(
          (await resolveRenderEquipment(
            { file: host, equipment: slots },
            CLI_BIN,
            new AbortController().signal,
          ))!,
          glbDir,
          setId,
        );
    await verifyEquippedViews(tools, host, equipArgs(glbs), views);
  });

export const testKnightArmorCapture = async (tools: ArmorCaptureTools): Promise<void> => {
  verifyFlushClearanceNegative();
  await captureArmorSet(tools, 'BipedRig', 'pair', KNIGHT_CAPTURE_VIEWS.slice(0, 1), [
    'walk',
    'reach',
  ]);
};
export const testKnightFlipbookCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureArmorSet(tools, 'BipedRig', 'pair', KNIGHT_CAPTURE_VIEWS.slice(1));
export const testBardingArmorCapture = async (tools: ArmorCaptureTools): Promise<void> => {
  await captureArmorSet(tools, 'QuadrupedRig', 'herd', BARDING_CAPTURE_VIEWS.slice(0, 1), [
    'walk',
    'gallop',
  ]);
  await withGlbDir((dir) => verifyCrossRigNegatives(dir, tools.runAsync));
};
export const testBardingFlipbookCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureArmorSet(tools, 'QuadrupedRig', 'herd', BARDING_CAPTURE_VIEWS.slice(1));
