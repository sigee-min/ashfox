import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type PlayableInteriorHook,
  type StyleDna,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import {
  compileInteriorProp,
  computeOrganicTransform,
} from '../../src/compiler/structure/interior/props';
import {
  diningChairPoses,
  snapRotateFacing,
} from '../../src/compiler/structure/interior/propFootprint';

const ORGANIC_DNA: StyleDna = {
  arch: 'rustic',
  furn: 'rustic',
  mood: 'warm_hearth',
  organic: 0.85,
};

const ZERO_DNA: StyleDna = {
  arch: 'japanese',
  furn: 'japanese',
  mood: 'zen_daylight',
  organic: 0,
};

const sitHookFor = (
  hooks: readonly PlayableInteriorHook[],
  propId: string,
): Extract<PlayableInteriorHook, { kind: 'sit' }> => {
  const hook = hooks.find((h) => h.kind === 'sit' && h.prop_id === propId);
  assert.ok(hook && hook.kind === 'sit', `expected sit hook for ${propId}`);
  return hook;
};

const seatCenterXZ16 = (
  boxes: readonly SubVoxelBoxIR[],
  propId: string,
): readonly [number, number] => {
  const seatBox = boxes.find(
    (b) =>
      b.id.startsWith(`${propId}:`) &&
      (b.id.includes(':seat_pad:') ||
        b.id.includes(':seat:') ||
        b.id.includes(':pad:') ||
        b.id.includes(':top:')),
  );
  assert.ok(seatBox, `expected seat box for ${propId}`);
  return [(seatBox.from_16[0] + seatBox.to_16[0]) / 2, (seatBox.from_16[2] + seatBox.to_16[2]) / 2];
};

const assertAnchorMatchesGeometry = (
  hook: Extract<PlayableInteriorHook, { kind: 'sit' }>,
  boxes: readonly SubVoxelBoxIR[],
  expectPivot: boolean,
): void => {
  const propBoxes = boxes.filter((b) => b.id.startsWith(`${hook.prop_id}:`));
  assert.ok(propBoxes.length > 0, `expected boxes for ${hook.prop_id}`);
  const anchor16 = [
    hook.position[0] * SUBVOXEL_UNITS_PER_BLOCK,
    hook.position[1] * SUBVOXEL_UNITS_PER_BLOCK,
    hook.position[2] * SUBVOXEL_UNITS_PER_BLOCK,
  ];
  const [centerX16, centerZ16] = seatCenterXZ16(propBoxes, hook.prop_id);
  assert.ok(
    Math.abs(anchor16[0]! - centerX16) < 1e-9 && Math.abs(anchor16[2]! - centerZ16) < 1e-9,
    `${hook.prop_id}: anchor XZ ${anchor16[0]},${anchor16[2]} != seat center ${centerX16},${centerZ16}`,
  );
  const pivotBox = propBoxes.find((b) => b.pivot_16 !== undefined);
  if (expectPivot) {
    assert.ok(pivotBox?.pivot_16, `${hook.prop_id}: expected pivot_16 on rotated seat`);
    assert.deepEqual(anchor16, pivotBox.pivot_16);
  } else {
    assert.equal(pivotBox, undefined, `${hook.prop_id}: expected no pivot_16 when unrotated`);
  }
};

const testOrganicDiningChairsAlignHooks = (): void => {
  const facings: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];
  let sawNonzeroOffset = false;
  for (const facing of facings) {
    const spec: InteriorPropSpec = {
      id: `dine_${facing}`,
      kind: 'dining_set',
      at: [4, 1, 4],
      size: [3, 1],
      facing,
      seat_count: 6,
    };
    const resA = compileInteriorProp(spec, ORGANIC_DNA, 404);
    const resB = compileInteriorProp(spec, ORGANIC_DNA, 404);
    assert.deepEqual(resA, resB, 'organic dining_set compilation must be deterministic');
    const poses = diningChairPoses(spec);
    poses.forEach((pose, idx) => {
      const chairId = `${spec.id}:chair_${idx}`;
      const hook = sitHookFor(resA.hooks, chairId);
      const j = computeOrganicTransform(404, chairId, ORGANIC_DNA.organic, undefined, true);
      if (j.offset_x_16 !== 0 || j.offset_z_16 !== 0) {
        sawNonzeroOffset = true;
        assert.ok(
          hook.position[0] !== pose.cx || hook.position[2] !== pose.cz,
          `${chairId}: jittered hook must not remain at pre-jitter pose`,
        );
      }
      assert.equal(
        hook.position[0],
        ((pose.cx - 0.5) * SUBVOXEL_UNITS_PER_BLOCK + j.offset_x_16 + 8) / SUBVOXEL_UNITS_PER_BLOCK,
      );
      assert.equal(hook.position[1], spec.at[1]);
      assert.equal(
        hook.position[2],
        ((pose.cz - 0.5) * SUBVOXEL_UNITS_PER_BLOCK + j.offset_z_16 + 8) / SUBVOXEL_UNITS_PER_BLOCK,
      );
      assertAnchorMatchesGeometry(hook, resA.boxes, true);
    });
  }
  assert.ok(sawNonzeroOffset, 'expected deterministic organic dining chairs with nonzero offsets');
};

const testOrganicStandaloneSeatsAlignHooks = (): void => {
  const specs: readonly InteriorPropSpec[] = [
    { id: 'stool_n', kind: 'stool', at: [3, 1, 5], facing: 'north' },
    { id: 'chair_e', kind: 'chair', at: [6, 1, 3], facing: 'east' },
    { id: 'swivel_s', kind: 'swivel_chair', at: [5, 1, 6], facing: 'south' },
    { id: 'cushion_w', kind: 'cushion', at: [2, 1, 4], facing: 'west' },
    { id: 'bench_e', kind: 'bench', at: [7, 1, 2], size: [2, 1], facing: 'east' },
  ];
  let sawNonzeroOffset = false;
  for (const spec of specs) {
    const res = compileInteriorProp(spec, ORGANIC_DNA, 77);
    const hook = sitHookFor(res.hooks, spec.id);
    const tr = computeOrganicTransform(
      77,
      spec.id,
      ORGANIC_DNA.organic,
      undefined,
      spec.kind !== 'bench',
      spec.kind === 'bench',
    );
    const [wB, dB] = spec.size ?? [1, 1];
    const [fw, fd] = spec.facing === 'east' || spec.facing === 'west' ? [dB, wB] : [wB, dB];
    const preX = spec.at[0] + fw / 2;
    const preZ = spec.at[2] + fd / 2;
    if (tr.offset_x_16 !== 0 || tr.offset_z_16 !== 0) {
      sawNonzeroOffset = true;
      assert.ok(
        hook.position[0] !== preX || hook.position[2] !== preZ,
        `${spec.id}: jittered standalone seat hook must include organic offset`,
      );
    }
    assertAnchorMatchesGeometry(hook, res.boxes, Math.abs(tr.rotation_y_deg) > 0.01);
  }
  assert.ok(sawNonzeroOffset, 'expected standalone organic seats with nonzero offsets');

  const mountChair: InteriorPropSpec = {
    id: 'mounted_stool',
    kind: 'stool',
    at: [3, 1, 5],
    facing: 'north',
    asset_alias: 'custom_stool',
  };
  const mountRes = compileInteriorProp(mountChair, ORGANIC_DNA, 77);
  const mountHook = sitHookFor(mountRes.hooks, mountChair.id);
  assert.deepEqual(
    mountRes.custom_mounts[0]?.at_16,
    mountHook.position.map((v) => v * SUBVOXEL_UNITS_PER_BLOCK),
  );
};

const testZeroJitterAndExplicitRotationControls = (): void => {
  const zeroStool: InteriorPropSpec = {
    id: 'stool_zero',
    kind: 'stool',
    at: [3, 1, 5],
    facing: 'north',
  };
  const zeroStoolRes = compileInteriorProp(zeroStool, ZERO_DNA, 77);
  const zeroStoolHook = sitHookFor(zeroStoolRes.hooks, zeroStool.id);
  assert.deepEqual(zeroStoolHook.position, [3.5, 1, 5.5]);
  assertAnchorMatchesGeometry(zeroStoolHook, zeroStoolRes.boxes, false);

  const overrideZero: InteriorPropSpec = {
    id: 'stool_override',
    kind: 'stool',
    at: [3, 1, 5],
    facing: 'west',
    organic_jitter: 0,
  };
  const overrideRes = compileInteriorProp(overrideZero, ORGANIC_DNA, 77);
  const overrideHook = sitHookFor(overrideRes.hooks, overrideZero.id);
  assert.deepEqual(overrideHook.position, [3.5, 1, 5.5]);
  assertAnchorMatchesGeometry(overrideHook, overrideRes.boxes, false);

  const zeroDining: InteriorPropSpec = {
    id: 'dine_zero',
    kind: 'dining_set',
    at: [4, 1, 4],
    size: [2, 1],
    facing: 'north',
    seat_count: 4,
  };
  const zeroDiningRes = compileInteriorProp(zeroDining, ZERO_DNA, 404);
  diningChairPoses(zeroDining).forEach((pose, idx) => {
    const chairId = `${zeroDining.id}:chair_${idx}`;
    const hook = sitHookFor(zeroDiningRes.hooks, chairId);
    assert.deepEqual(hook.position, [pose.cx, 1, pose.cz]);
    assertAnchorMatchesGeometry(hook, zeroDiningRes.boxes, false);
  });

  for (const deg of [90, 30]) {
    const rotStool: InteriorPropSpec = {
      id: `stool_rot_${deg}`,
      kind: 'stool',
      at: [3, 1, 5],
      facing: 'north',
      rotation_deg: deg,
    };
    const rotRes = compileInteriorProp(rotStool, ORGANIC_DNA, 77);
    const rotHook = sitHookFor(rotRes.hooks, rotStool.id);
    assert.deepEqual(rotHook.position, [3.5, 1, 5.5]);
    assert.equal(rotHook.facing, snapRotateFacing('north', deg).facing);
    assertAnchorMatchesGeometry(rotHook, rotRes.boxes, true);
  }

  const rotDining: InteriorPropSpec = {
    id: 'dine_rot',
    kind: 'dining_set',
    at: [4, 1, 4],
    size: [3, 1],
    facing: 'north',
    rotation_deg: 90,
    seat_count: 2,
  };
  const rotDiningZero = compileInteriorProp(rotDining, ZERO_DNA, 404);
  diningChairPoses(rotDining).forEach((pose, idx) => {
    const chairId = `${rotDining.id}:chair_${idx}`;
    const hook = sitHookFor(rotDiningZero.hooks, chairId);
    assert.deepEqual(hook.position, [pose.cx, 1, pose.cz]);
    assert.equal(hook.facing, pose.facing);
    assertAnchorMatchesGeometry(hook, rotDiningZero.boxes, false);
  });
  const rotDiningOrganic = compileInteriorProp(rotDining, ORGANIC_DNA, 404);
  diningChairPoses(rotDining).forEach((_pose, idx) => {
    const chairId = `${rotDining.id}:chair_${idx}`;
    const hook = sitHookFor(rotDiningOrganic.hooks, chairId);
    assertAnchorMatchesGeometry(hook, rotDiningOrganic.boxes, true);
  });
};

testOrganicDiningChairsAlignHooks();
testOrganicStandaloneSeatsAlignHooks();
testZeroJitterAndExplicitRotationControls();
console.log('ashfox interior seat hook organic translation tests ok');
