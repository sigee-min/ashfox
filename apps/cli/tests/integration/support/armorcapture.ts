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
interface CaptureViewSpec {
  readonly view: string;
  readonly width: number;
  readonly height: number;
  readonly minDiffPixels: number;
  readonly label: string;
}
interface ArmorCaptureTools {
  readonly runAsync: RunCli;
  readonly png: (bytes: Buffer, width: number, height: number) => void;
  readonly countChromaticPixels: (bytes: Buffer, minChroma?: number) => number;
}

const equipArgs = (slots: Readonly<Record<string, string>>): string[] =>
  Object.entries(slots).flatMap(([slot, file]) => ['--equip', `${slot}=${file}`]);

const assertWorldAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  assert.ok(
    a.getWorldPosition(new THREE.Vector3()).distanceTo(b.getWorldPosition(new THREE.Vector3())) <
      1e-4,
    `${label}: pos`,
  );
  assert.ok(
    Math.abs(
      a
        .getWorldQuaternion(new THREE.Quaternion())
        .dot(b.getWorldQuaternion(new THREE.Quaternion())),
    ) > 0.9999,
    `${label}: quat`,
  );
};

const writeEquipmentGlbs = (
  equipment: Readonly<Record<string, ModelEquipmentInput>>,
  outDir: string,
  prefix: string,
): Record<string, string> => {
  const paths: Record<string, string> = {};
  for (const [slot, item] of Object.entries(equipment)) {
    assert.ok(item.kind === 'glb', `${prefix}/${slot}: expected GLB`);
    const file = path.join(outDir, `${prefix}_${slot}.glb`);
    fs.writeFileSync(file, item.bytes);
    paths[slot] = file;
  }
  return paths;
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
  assert.ok(prepared.product?.kind === 'model' && prepared.document);
  const equipment = await resolveRenderEquipment(
    { file: hostFile, equipment: slots },
    CLI_BIN,
    new AbortController().signal,
  );
  assert.ok(equipment);
  const handle = await loadModelGlbScene(prepared.document, {
    glbMeta: {
      hooks: prepared.product.hooks,
      rigContract: prepared.product.telemetry?.rigContract,
      rigSockets: prepared.product.telemetry?.rigSockets,
    },
    equipment,
  });
  try {
    const hostAnchors = collectAnchors(handle.root);
    const mounted = Object.keys(slots).map((slot) => {
      const hostAnchor = hostAnchors[slot];
      const pieceRoot = hostAnchor?.children[0];
      const pieceMount = pieceRoot ? collectAnchors(pieceRoot).mount : undefined;
      assert.ok(hostAnchor && pieceRoot && pieceMount, `missing mounted piece for ${slot}`);
      const meta = readAshfoxArmorMeta(pieceRoot, undefined, slot);
      assert.ok(
        meta &&
          meta.rig === expectedRig &&
          meta.slot === slot &&
          meta.setId === expectedSetId &&
          meta.clearanceU >= 0.35,
      );
      return { slot, hostAnchor, pieceMount };
    });
    for (const clipName of clips) {
      let maxDisp = 0;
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
          const cur = item.hostAnchor.getWorldPosition(new THREE.Vector3());
          const init = basePos.get(item.slot);
          if (!init) basePos.set(item.slot, cur);
          else maxDisp = Math.max(maxDisp, cur.distanceTo(init));
        }
      }
      assert.ok(maxDisp > 1e-3, `${expectedSetId}/${clipName}: driving bones must animate`);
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
    if (
      Math.max(
        Math.abs(eq.rgba[i]! - base.rgba[i]!),
        Math.abs(eq.rgba[i + 1]! - base.rgba[i + 1]!),
        Math.abs(eq.rgba[i + 2]! - base.rgba[i + 2]!),
        Math.abs(eq.rgba[i + 3]! - base.rgba[i + 3]!),
      ) >= minDelta
    )
      changed += 1;
  }
  return changed;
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
    for (const [res, label] of [
      [base, `${v.label} (base)`],
      [eq, v.label],
    ] as const) {
      assert.equal(res.status, 0, `${label}: ${res.stderr.toString()}`);
      tools.png(res.stdout, v.width, v.height);
      assert.ok(tools.countChromaticPixels(res.stdout, 30) > 1000, `${label}: non-blank`);
    }
    assert.ok(countDiffPixels(eq.stdout, base.stdout) >= v.minDiffPixels, v.label);
  }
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

interface ExpectedCaptureFailure {
  readonly reason: string;
  readonly socket: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJsonRecord = (raw: string, label: string): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    assert.fail(`${label}: malformed JSON (${String(error)}): ${raw}`);
  }
  assert.ok(isRecord(parsed), `${label}: expected JSON object`);
  return parsed;
};

const normalizeExceptionHeadline = (value: string): string =>
  (value.split(/\r?\n/, 1)[0] ?? '').replace(/^Uncaught (?:\(in promise\) )?/, '');

const assertNestedCaptureFailure = (
  stderr: Buffer,
  expected: ExpectedCaptureFailure,
  label: string,
): void => {
  const raw = stderr.toString('utf8');
  const envelope = parseJsonRecord(raw, `${label} stderr`);
  assert.equal(envelope.ok, false, `${label}: expected ok=false`);
  assert.ok(isRecord(envelope.error), `${label}: expected error object`);
  assert.equal(envelope.error.code, 'capture.render', `${label}: expected capture.render code`);
  const message = envelope.error.message;
  assert.ok(typeof message === 'string', `${label}: expected string error.message`);
  const details = parseJsonRecord(message, `${label} capture.render message`);
  const desc =
    isRecord(details.exception) && typeof details.exception.description === 'string'
      ? normalizeExceptionHeadline(details.exception.description)
      : '';
  const text = typeof details.text === 'string' ? normalizeExceptionHeadline(details.text) : '';
  const headline = desc || text;
  assert.ok(headline.length > 0, `${label}: missing exception text`);
  const prefix = `AshfoxEquipError: ${expected.reason} "${expected.socket}":`;
  assert.ok(
    headline.startsWith(prefix),
    `${label}: expected "${prefix}" in exception headline, got "${headline}"`,
  );
};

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
  const cases: readonly (readonly [string, string, ExpectedCaptureFailure])[] = [
    [
      human,
      `armor_saddle=${quad.armor_saddle}`,
      { reason: 'Unknown socket', socket: 'armor_saddle' },
    ],
    [
      horse,
      `armor_head=${biped.armor_head}`,
      { reason: 'Armor rig mismatch on socket', socket: 'armor_head' },
    ],
  ];
  const results = await Promise.all(
    cases.map(([host, equip]) => runAsync(['render', host, '--equip', equip])),
  );
  cases.forEach(([, , expected], i) => {
    const r = results[i]!;
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout.length, 0);
    assertNestedCaptureFailure(r.stderr, expected, `cross-rig[${expected.socket}]`);
  });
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

export const testKnightArmorCapture = (tools: ArmorCaptureTools): Promise<void> =>
  captureArmorSet(tools, 'BipedRig', 'pair', KNIGHT_CAPTURE_VIEWS.slice(0, 1), ['walk', 'reach']);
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
