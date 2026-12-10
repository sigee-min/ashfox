import assert from 'node:assert/strict';
import type { AssetJointLimitsDecl } from '../../../src/project/program/asset/contract';
import { parseAssetSource } from '../../../src/project/program/asset/parse';

const path = 'parts.ashfox';
const source = `ashfox 1
module parts {
  component Body {
    geometry { bone root {} }
  }
  component Hand {
    geometry { bone fingers {} }
  }
  rig contract Rig {
    joint elbow {
      channels = rotation;
      limits { pitch = 0..1; yaw = 2..3; roll = 4..5; }
    }
    joint wrist {
      channels = rotation;
      limits { pitch = 6..7; }
    }
  }
}`;

const valid = parseAssetSource(source, path);
assert.deepEqual(valid.diagnostics, []);
assert.ok(valid.unit);
const [body, hand, rig] = valid.unit.declarations;
assert.ok(body?.kind === 'component');
assert.ok(hand?.kind === 'component');
assert.ok(rig?.kind === 'rig-contract');
assert.equal(body.geometry.statements.length, 1);
assert.equal(hand.geometry.statements.length, 1);

const [elbow, wrist] = rig.joints;
assert.ok(elbow?.limits);
assert.ok(wrist?.limits);
const rangeText = (range: AssetJointLimitsDecl['pitch']) =>
  range?.map(({ span }) => source.slice(span.start.offset, span.end.offset));
assert.deepEqual(rangeText(elbow.limits.pitch), ['0', '1']);
assert.deepEqual(rangeText(elbow.limits.yaw), ['2', '3']);
assert.deepEqual(rangeText(elbow.limits.roll), ['4', '5']);
assert.deepEqual(rangeText(wrist.limits.pitch), ['6', '7']);
assert.equal(wrist.limits.yaw, null);
assert.equal(wrist.limits.roll, null);

const assertDuplicate = (
  original: string,
  duplicate: string,
  token: string,
  code: string,
  message: string,
): void => {
  const invalid = source.replace(original, original + duplicate);
  const offset = source.indexOf(original) + original.length + duplicate.indexOf(token);
  const parsed = parseAssetSource(invalid, path);
  assert.equal(parsed.unit, null);
  assert.equal(parsed.diagnostics.length, 1);
  const [diagnostic] = parsed.diagnostics;
  assert.ok(diagnostic);
  assert.equal(diagnostic.code, code);
  assert.equal(diagnostic.message, message);
  assert.equal(diagnostic.path, path);
  assert.equal(diagnostic.span.start.offset, offset);
  assert.equal(diagnostic.span.end.offset, offset + token.length);
};

assertDuplicate(
  'geometry { bone root {} }',
  '\n    geometry { bone duplicate {} }',
  'geometry',
  'asset.duplicate-geometry',
  'A component may contain only one geometry block.',
);
assertDuplicate(
  'limits { pitch = 0..1; yaw = 2..3; roll = 4..5; }',
  '\n      limits { yaw = 8..9; }',
  'limits',
  'asset.duplicate-joint-limits',
  'A joint may contain only one limits block.',
);

for (const axis of ['pitch', 'yaw', 'roll']) {
  assertDuplicate(
    'roll = 4..5;',
    ` ${axis} = 8..9;`,
    axis,
    'asset.duplicate-limit-axis',
    `Joint limit axis "${axis}" may be declared only once per limits block.`,
  );
}
