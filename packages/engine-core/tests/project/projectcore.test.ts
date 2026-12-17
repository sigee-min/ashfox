import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  FNV1A_OFFSET,
  FNV1A_PRIME,
  applyEasing,
  assertClosedKeys,
  clampByte,
  encodeUtf8,
  fnv1a32,
  linearChannelToSrgb,
  modInt,
  smoothstep01,
  srgbChannelToLinear,
} from '@ashfox/internal-contracts';
import {
  adaptProjectForExport,
  effectivelyVisibleSceneNodeIds,
  isSceneNodeEffectivelyVisible,
  validateProjectDocument,
} from '../../src';
import { createProjectDocument } from '../../src/project/create';
import { sha256ByteDigest, sha256Digest } from '../../src/provenance/digest';
import { createValidationContext } from '../../src/validation/context';
import type { InvariantFinding } from '../../src/validation/contract';
import { createSceneProject } from '../helpers';

// 1. Validation context immutability, isolation, and duplicate ID ordering.
{
  const context = createValidationContext();
  const source: InvariantFinding = {
    code: 'document.required_value',
    severity: 'error',
    message: 'first',
    path: 'first',
    entityIds: ['entity.first'],
  };
  context.add(source);
  source.message = 'mutated outside';
  source.entityIds = ['mutated.outside'];
  const first = context.findings;
  assert.ok(
    Object.isFrozen(first) && Object.isFrozen(first[0]) && Object.isFrozen(first[0]?.entityIds),
  );
  assert.deepEqual(first, [
    {
      code: 'document.required_value',
      severity: 'error',
      message: 'first',
      path: 'first',
      entityIds: ['entity.first'],
    },
  ]);
  assert.throws(
    () =>
      (first as InvariantFinding[]).push({
        code: 'document.required_value',
        severity: 'error',
        message: 'bypass',
        path: 'bypass',
      }),
    TypeError,
  );
  context.registerId('same-id', 'scene.nodes.first');
  context.registerId('same-id', 'scene.nodes.second');
  assert.equal(first.length, 1);
  assert.deepEqual(
    context.findings.map((f) => [f.code, f.path]),
    [
      ['document.required_value', 'first'],
      ['identity.duplicate', 'scene.nodes.second'],
    ],
  );
}

// 2. SHA-256 reference parity, padding boundaries, offset views, and input preservation.
{
  const expected = (bytes: Uint8Array) =>
    'sha256:' + createHash('sha256').update(bytes).digest('hex');
  for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1024, 1048576]) {
    const storage = Uint8Array.from({ length: length + 19 }, (_, i) => (i * 31 + 7) & 255);
    const bytes = storage.subarray(7, length + 7);
    const original = storage.slice();
    assert.equal(sha256ByteDigest(bytes), expected(bytes), `length ${length}`);
    assert.deepEqual(storage, original);
    if (length <= 129) {
      assert.equal(sha256ByteDigest(Array.from(bytes)), expected(bytes));
      assert.equal(sha256ByteDigest(Object.assign({ length }, Array.from(bytes))), expected(bytes));
    }
  }
  for (const value of ['', 'abc', '새소리 🐦', '\ud800', 'a'.repeat(1000000)]) {
    assert.equal(sha256Digest(value), 'sha256:' + createHash('sha256').update(value).digest('hex'));
  }
  const converted = [256, -1, 1.5, NaN, Infinity];
  assert.equal(sha256ByteDigest(converted), expected(Uint8Array.from(converted)));
}

// 3. Project document factory, coordinate system authority, and export adaptation.
{
  const project = createProjectDocument({
    id: 'project-empty',
    name: ' Empty project ',
    revision: 'local-0001',
    createdAt: '2026-07-29T00:00:00.000Z',
  });
  assert.equal(project.name, 'Empty project');
  assert.deepEqual(project.settings.textureResolution, { width: 16, height: 16 });
  assert.equal(project.settings.surfacePixelDensity, 1);
  assert.deepEqual(project.settings.coordinateSystem, {
    up: 'y',
    handedness: 'right',
    unit: 'pixel',
    rotationUnit: 'degree',
    rotationOrder: 'xyz',
  });
  assert.equal(JSON.parse(JSON.stringify(project.settings)).coordinateSystem.unit, 'pixel');
  assert.deepEqual(project.scene, { roots: [], nodes: {} });
  assert.equal(Object.hasOwn(project, 'formatProfile'), false);
  assert.equal(validateProjectDocument(project).valid, true);
  assert.equal(
    validateProjectDocument({
      ...project,
      settings: {
        ...project.settings,
        coordinateSystem: { ...project.settings.coordinateSystem, unit: 'block' },
      },
    }).valid,
    false,
  );
  const missingUnit = JSON.parse(JSON.stringify(project)) as {
    settings: { coordinateSystem: { unit?: string } };
  };
  delete missingUnit.settings.coordinateSystem.unit;
  assert.equal(validateProjectDocument(missingUnit).valid, false);

  const bedrock = adaptProjectForExport(project, {
    target: 'bedrock',
    namespace: 'ashfox',
    modelPath: 'empty_project',
  });
  const glb = adaptProjectForExport(project, { target: 'glb', modelPath: 'empty_project' });
  assert.equal(bedrock.formatProfile.id, 'minecraft.bedrock');
  assert.equal(glb.formatProfile.id, 'gltf.2');
  assert.equal(glb.formatProfile.container, 'glb');
  for (const view of [bedrock, glb]) {
    assert.throws(
      () => adaptProjectForExport(view, { target: 'glb', modelPath: 'empty_project' }),
      /canonical project/,
    );
  }
  assert.throws(
    () =>
      createProjectDocument({
        id: 'project-invalid',
        name: ' ',
        revision: 'local-0001',
        createdAt: '2026-07-29T00:00:00.000Z',
      }),
    /Project name/,
  );
  const updated = createProjectDocument({
    id: 'project-updated',
    name: 'Updated project',
    revision: 'local-0002',
    createdAt: ' 2026-07-29T00:00:00.000Z ',
    updatedAt: ' 2026-07-30T12:00:00.000Z ',
  });
  assert.equal(updated.createdAt, '2026-07-29T00:00:00.000Z');
  assert.equal(updated.updatedAt, '2026-07-30T12:00:00.000Z');
  assert.equal(project.updatedAt, project.createdAt);
  assert.throws(
    () =>
      createProjectDocument({
        id: 'project-invalid-updated',
        name: 'Invalid update',
        revision: 'local-0003',
        createdAt: '2026-07-29T00:00:00.000Z',
        updatedAt: '   ',
      }),
    /Update timestamp/,
  );
}

// 4. Internal-contracts math/hashing/color SSOT parity.
{
  assert.equal(FNV1A_OFFSET, 2166136261);
  assert.equal(FNV1A_PRIME, 16777619);
  assert.equal(fnv1a32(''), FNV1A_OFFSET);
  assert.equal(fnv1a32('abc'), fnv1a32(encodeUtf8('abc')));
  assert.notEqual(fnv1a32('abc', 1), fnv1a32('abc'));
  assert.equal(modInt(-1, 4), 3);
  assert.equal(modInt(5, 4), 1);
  assert.equal(modInt(-8, 4), 0);
  assert.equal(clampByte(-5), 0);
  assert.equal(clampByte(127.6), 128);
  assert.equal(clampByte(300), 255);
  assert.equal(smoothstep01(0), 0);
  assert.equal(smoothstep01(0.5), 0.5);
  assert.equal(smoothstep01(1), 1);
  for (const [mode, expected] of [
    ['linear', 0.5],
    ['ease_in', 0.25],
    ['ease_out', 0.75],
    ['smooth', 0.5],
    ['ease_in_out', 0.5],
  ] as const) {
    assert.equal(applyEasing(0.5, mode), expected);
  }
  assert.equal(applyEasing(0.5, 'snap', 'step'), 0);
  assert.equal(applyEasing(1, 'snap', 'step'), 1);
  assert.ok(Math.abs(applyEasing(0.5, 'snap', 'power') - Math.pow(0.5, 0.38)) < 1e-12);
  assert.doesNotThrow(() => assertClosedKeys({ a: 1, b: 2 }, ['a', 'b'], 'test'));
  assert.throws(() => assertClosedKeys({ a: 1, bad: 2 }, ['a'], 'test'), /Unknown key "bad"/);
  assert.ok(Math.abs(linearChannelToSrgb(srgbChannelToLinear(0.5)) - 0.5) < 1e-12);
  assert.equal(srgbChannelToLinear(0), 0);
  assert.ok(Math.abs(linearChannelToSrgb(2) - 1) < 1e-12);
}

// 5. Effective scene node visibility (hidden root, hidden intermediate, cyclic parent, missing node).
{
  const hiddenRoot = createSceneProject();
  hiddenRoot.scene.nodes['bone-root'].visible = false;
  assert.equal(isSceneNodeEffectivelyVisible(hiddenRoot, 'cube-body'), false);
  assert.deepEqual([...effectivelyVisibleSceneNodeIds(hiddenRoot)], []);

  const nested = structuredClone(createSceneProject());
  const root = nested.scene.nodes['bone-root'];
  const cube = nested.scene.nodes['cube-body'];
  assert.ok(root.kind === 'bone' && cube.kind === 'cube');
  nested.scene = {
    ...nested.scene,
    nodes: {
      ...nested.scene.nodes,
      'bone-hidden': {
        ...root,
        id: 'bone-hidden',
        name: 'hidden',
        parentId: 'bone-root',
        visible: false,
      },
      'cube-body': { ...cube, parentId: 'bone-hidden', visible: true },
    },
  };
  assert.deepEqual([...effectivelyVisibleSceneNodeIds(nested)].sort(), ['bone-root']);

  const cyclic = structuredClone(createSceneProject());
  cyclic.scene = {
    ...cyclic.scene,
    roots: [],
    nodes: {
      'bone-root': { ...root, parentId: 'cube-body' },
      'cube-body': { ...cube, parentId: 'bone-root' },
    },
  };
  assert.deepEqual([...effectivelyVisibleSceneNodeIds(cyclic)], []);
  assert.equal(isSceneNodeEffectivelyVisible(cyclic, 'missing-node'), false);
}

console.log('projectcore: context, digest, factory, parity and visibility checks ok');
