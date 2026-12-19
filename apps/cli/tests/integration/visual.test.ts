import assert from 'node:assert/strict';
import { encodeRgbaBufferPng } from '@ashfox/engine-core';
import { verifyNightGateBoundaries } from './support/nightgrade';
import { verifyNpcGateBoundaries } from './support/npcgrade';
import { verifyStreetMetrics } from './support/worldgates';
import { verifyTexturePatches } from './support/texturegrade';
import { foliage, frameStats } from './support/treeframes';
import {
  countDiffPixels,
  verifyCrossRigNegatives,
  verifyRigTracking,
} from './support/armorcapture';
import { writeArmorFixture } from './support/armorfixture';
import { withTempDir } from './support/observecheck';

const withGlbDir = (run: (glbDir: string) => Promise<void>) =>
  withTempDir('ashfox-armor-glbs-', run);

type Color = readonly [number, number, number];
const png = (width: number, height: number, color: (x: number, y: number) => Color) => {
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) bytes.set([...color(x, y), 255], (y * width + x) * 4);
  return Buffer.from(encodeRgbaBufferPng(bytes, width, height));
};

verifyNightGateBoundaries();
verifyNpcGateBoundaries();
const day = png(64, 450, () => [180, 180, 180]);
const street = (neon: boolean, tree: boolean) =>
  png(64, 450, (_x, y) =>
    y < 3
      ? [240, 240, 240]
      : y < 6 && neon
        ? [190, 10, 20]
        : y >= 388 && tree
          ? [10, 100, 10]
          : [65, 60, 55],
  );
verifyStreetMetrics('transit', day, street(true, true));
assert.throws(() => verifyStreetMetrics('transit', day, street(false, true)), /neon/);
assert.throws(() => verifyStreetMetrics('transit', day, street(true, false)), /canopy/);

const colors: readonly Color[] = [
  [10, 90, 20],
  [10, 90, 85],
  [200, 50, 160],
  [180, 60, 30],
];
const canopy = png(24, 36, (x, y) => (y < 12 ? [10, 50, 200] : colors[Math.floor(x / 6)]!));
const stats = frameStats(canopy);
assert.equal(foliage(stats), 288);
const plain = png(24, 36, () => [0, 0, 0]);
const striped = png(24, 36, (x) => [x % 2 ? 24 : 23, 0, 0]);
assert.equal(countDiffPixels(striped, plain), 432);
verifyTexturePatches(striped, [['detail', 0, 0, 24, 36, 0.3]]);
assert.throws(() => verifyTexturePatches(plain, [['flat', 0, 0, 24, 36, 0.3]]), /lost texture/);

const cliErrorEnvelope = (code: string, message: string): Buffer =>
  Buffer.from(
    JSON.stringify({
      ok: false,
      error: {
        code,
        message,
        diagnostics: [{ severity: 'error', code, message }],
      },
    }) + '\n',
    'utf8',
  );

const exceptionDetailsJson = (
  text: string,
  description: string,
  callFrames: readonly Record<string, unknown>[] = [
    { functionName: 'av', scriptId: '4', url: '', lineNumber: 8074, columnNumber: 13690 },
  ],
): string =>
  JSON.stringify({
    exceptionId: 1,
    text,
    lineNumber: 8075,
    columnNumber: 13691,
    scriptId: '4',
    stackTrace: { callFrames },
    exception: {
      type: 'object',
      subtype: 'error',
      className: 'vl',
      description,
      objectId: '-7954214468250434776.1.1',
    },
  });

const stubCliRun = (saddleStderr: Buffer, headStderr: Buffer) => async (args: string[]) => {
  const equip = args[args.indexOf('--equip') + 1] ?? '';
  const stderr = equip.startsWith('armor_saddle=') ? saddleStderr : headStderr;
  return { status: 3, stdout: Buffer.alloc(0), stderr };
};

const verifyCrossRigCliErrorDecode = async (dir: string): Promise<void> => {
  const validSaddle = cliErrorEnvelope(
    'capture.render',
    exceptionDetailsJson(
      'Uncaught (in promise) AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.',
      'AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.\n    at av (<anonymous>:8075:13691)',
    ),
  );
  const validHead = cliErrorEnvelope(
    'capture.render',
    exceptionDetailsJson(
      'Uncaught (in promise) AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "BipedRig", but host rig is "QuadrupedRig".',
      'AshfoxEquipError: Armor rig mismatch on socket "armor_head": piece targets "BipedRig", but host rig is "QuadrupedRig".\n    at av (<anonymous>:8075:13691)',
    ),
  );
  await verifyCrossRigNegatives(dir, stubCliRun(validSaddle, validHead));

  const badCases: readonly (readonly [string, Buffer, Buffer, RegExp])[] = [
    ['malformed outer json', Buffer.from('{bad json\n', 'utf8'), validHead, /malformed JSON/],
    [
      'malformed nested json',
      cliErrorEnvelope('capture.render', '{not-json'),
      validHead,
      /malformed JSON/,
    ],
    [
      'wrong error code',
      cliErrorEnvelope(
        'observe.option',
        exceptionDetailsJson(
          'Uncaught (in promise) AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.',
          'AshfoxEquipError: Unknown socket "armor_saddle": the rig declares no anchor or socket with that id.',
        ),
      ),
      validHead,
      /capture\.render/,
    ],
    ['switched sockets', validHead, validSaddle, /Unknown socket "armor_saddle"/],
    [
      'wrong socket on unknown-socket reason',
      cliErrorEnvelope(
        'capture.render',
        exceptionDetailsJson(
          'Uncaught (in promise) AshfoxEquipError: Unknown socket "armor_head": the rig declares no anchor or socket with that id.',
          'AshfoxEquipError: Unknown socket "armor_head": the rig declares no anchor or socket with that id.',
        ),
      ),
      validHead,
      /Unknown socket "armor_saddle"/,
    ],
    [
      'phrase only in description stack trace',
      cliErrorEnvelope(
        'capture.render',
        exceptionDetailsJson(
          'Uncaught (in promise) TypeError: unrelated failure',
          'TypeError: unrelated failure\n    at AshfoxEquipError: Unknown socket "armor_saddle": (<anonymous>:1:1)',
        ),
      ),
      validHead,
      /Unknown socket "armor_saddle"/,
    ],
    [
      'phrase only in stackTrace callFrames',
      validSaddle,
      cliErrorEnvelope(
        'capture.render',
        exceptionDetailsJson(
          'Uncaught (in promise) Error: unrelated failure',
          'Error: unrelated failure\n    at render (<anonymous>:1:1)',
          [
            {
              functionName: 'AshfoxEquipError: Armor rig mismatch on socket "armor_head":',
              scriptId: '4',
              url: 'Armor rig mismatch on socket "armor_head"',
              lineNumber: 1,
              columnNumber: 1,
            },
          ],
        ),
      ),
      /Armor rig mismatch on socket "armor_head"/,
    ],
  ];
  for (const [label, saddleErr, headErr, pattern] of badCases) {
    await assert.rejects(
      verifyCrossRigNegatives(dir, stubCliRun(saddleErr, headErr)),
      pattern,
      label,
    );
  }
};

(async () => {
  await withGlbDir(verifyCrossRigNegatives);
  await withGlbDir(verifyCrossRigCliErrorDecode);
  for (const [rig, set, clips] of [
    ['BipedRig', 'pair', ['walk', 'reach']],
    ['QuadrupedRig', 'herd', ['walk', 'gallop']],
  ] as const) {
    await withGlbDir(async (dir) => {
      const { host, slots } = writeArmorFixture(dir, rig, set);
      await verifyRigTracking(host, slots, rig, set, [...clips], dir);
    });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
