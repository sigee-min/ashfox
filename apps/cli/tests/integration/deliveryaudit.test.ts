import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStandaloneWorkspace,
  evaluateGlbPerformance,
  modelPerformanceKind,
  parseGlbContainer,
  type DirectoryFile,
} from '@ashfox/engine-core';
import {
  CAMERA_STD_PATH,
  compileDirectoryWorkspace,
} from '../../../../packages/engine-core/tests/support/camera';
import type { GltfDocument } from '../../../../packages/engine-core/src/export/targets/gltf/contract';
import { readResolvedCamera } from '../../../../packages/library/sdk/spec/camera';
import { makeTransientSnapshot } from '../../../../packages/asset-build/src/bundle/compile';
import { inspect } from '../../src/observe/inspect';
import { prepare } from '../../src/observe/prepare';
import { BuildFailure, type Artifact } from '../../../../packages/asset-build/src/bundle/contract';
import * as deliveryContract from '../../../../packages/asset-build/src/bundle/delivery/contract';
import { modelDeliveryStrategy } from '../../../../packages/asset-build/src/bundle/delivery/model';
import * as deliveryRegistry from '../../../../packages/asset-build/src/bundle/delivery/registry';
import {
  deliverAuditedTarget,
  deliverProductTarget,
  prepareProductDelivery,
} from '../../../../packages/asset-build/src/bundle/delivery/registry';
import { spriteDeliveryStrategy } from '../../../../packages/asset-build/src/bundle/delivery/sprite';
import { vfxDeliveryStrategy } from '../../../../packages/asset-build/src/bundle/delivery/vfx';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
type AuditedProductDelivery = ReturnType<typeof prepareProductDelivery>;
const fixture = (folder: string, name: string) => {
  const sourcePath = `assets/${folder}/${name}.ashfox`;
  const source = fs.readFileSync(
    path.join(__dirname, '../../../../docs/showcase', sourcePath),
    'utf8',
  );
  const files = resolveStdLibraryFiles([{ path: sourcePath, source }]);
  const { configJson } = buildStandaloneWorkspace({
    entries: [{ name, path: sourcePath }],
    filePaths: files.map((file) => file.path),
  });
  return { configuration: configJson, files, sourcePath, source };
};

const inlineFixture = (folder: string, name: string, source: string) => {
  const sourcePath = `assets/${folder}/${name}.ashfox`;
  const files: readonly DirectoryFile[] = resolveStdLibraryFiles([{ path: sourcePath, source }]);
  const { configJson } = buildStandaloneWorkspace({
    entries: [{ name, path: sourcePath }],
    filePaths: files.map((file) => file.path),
  });
  return { configuration: configJson, files };
};

const fileHashes = (files: readonly Artifact[]) =>
  files.map((file) => [file.path, createHash('sha256').update(file.bytes).digest('hex')]);

const spyStrategy = <T extends deliveryRegistry.CompiledProduct>(
  strategy: deliveryContract.ProductDeliveryStrategy<T>,
) => {
  const mutable = strategy as {
    assertGate: typeof strategy.assertGate;
    compileArtifacts: typeof strategy.compileArtifacts;
  };
  const origGate = mutable.assertGate;
  const origCompile = mutable.compileArtifacts;
  const gateTargets: string[] = [];
  const compileTargets: string[] = [];
  mutable.assertGate = (targetName, product, settings) => {
    gateTargets.push(targetName);
    return origGate(targetName, product, settings);
  };
  mutable.compileArtifacts = (target, product, context) => {
    compileTargets.push(target.name);
    return origCompile(target, product, context);
  };
  return {
    gateTargets,
    compileTargets,
    restore: () => {
      mutable.assertGate = origGate;
      mutable.compileArtifacts = origCompile;
    },
  };
};

const spyGlbBudget = (failOnTarget?: string) => {
  const mutable = deliveryContract as {
    evaluateGlbBudget: typeof deliveryContract.evaluateGlbBudget;
  };
  const origBudget = mutable.evaluateGlbBudget;
  const budgetTargets: string[] = [];
  mutable.evaluateGlbBudget = (target, perfKind, files, sourcePath) => {
    budgetTargets.push(target.name);
    if (failOnTarget && target.name === failOnTarget) {
      throw new BuildFailure(
        'quality.gate',
        `GLB "${target.name}" exceeded ${perfKind ?? 'prop'} performance budget: injected`,
        3,
      );
    }
    return origBudget(target, perfKind, files, sourcePath);
  };
  return {
    budgetTargets,
    restore: () => {
      mutable.evaluateGlbBudget = origBudget;
    },
  };
};

const assertModelAuditOnce = async (): Promise<void> => {
  const { configuration, files } = fixture('models', 'tideline_heron');
  const single = [{ name: 'primary', format: 'glb', directory: 'dist/primary' }] as const;
  const pair = [
    { name: 'primary', format: 'glb', directory: 'dist/primary' },
    { name: 'secondary', format: 'glb', directory: 'dist/secondary' },
  ] as const;

  const oneSpy = spyStrategy(modelDeliveryStrategy);
  const oneBudget = spyGlbBudget();
  try {
    const reply = await executeWorkerTask({
      kind: 'build-model',
      configuration,
      files,
      targets: single,
    });
    assert.ok(reply.kind === 'build-entry' && reply.productKind === 'model');
    assert.deepEqual(oneSpy.gateTargets, ['primary']);
    assert.deepEqual(oneSpy.compileTargets, ['primary']);
    assert.deepEqual(oneBudget.budgetTargets, ['primary']);
  } finally {
    oneSpy.restore();
    oneBudget.restore();
  }

  const twoSpy = spyStrategy(modelDeliveryStrategy);
  const twoBudget = spyGlbBudget();
  let pairReply: Awaited<ReturnType<typeof executeWorkerTask>>;
  try {
    pairReply = await executeWorkerTask({
      kind: 'build-model',
      configuration,
      files,
      targets: pair,
    });
    assert.deepEqual(twoSpy.gateTargets, ['primary']);
    assert.deepEqual(twoSpy.compileTargets, ['primary', 'secondary']);
    assert.deepEqual(twoBudget.budgetTargets, ['primary', 'secondary']);
  } finally {
    twoSpy.restore();
    twoBudget.restore();
  }

  assert.ok(pairReply.kind === 'build-entry' && pairReply.productKind === 'model');
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok && compiled.products[0]?.kind === 'model');
  const product = compiled.products[0];
  const expected = await Promise.all(
    pair.map((target) =>
      deliverProductTarget(target, product, {
        buildKey: '0000000000000000000000000000000000000000000000000000000000000000',
        extractLineage: true,
      }),
    ),
  );
  assert.deepEqual(
    pairReply.targets.map((t) => [t.targetName, fileHashes(t.files)]),
    pair.map((t, i) => [t.name, fileHashes(expected[i]!.files)]),
  );
};

const inspectCameraDelivery = async (configuration: string, files: readonly DirectoryFile[]) => {
  const prepared = prepare(makeTransientSnapshot(configuration, files));
  const product = prepared.product;
  assert.ok(product?.kind === 'model' && prepared.project);
  const delivered = await deliverProductTarget({ name: 'camera_probe', format: 'glb' }, product, {
    buildKey: prepared.revision,
    extractLineage: true,
  });
  const glb = delivered.files.find((file) => file.path.endsWith('.glb'));
  assert.ok(glb);
  const parsed = parseGlbContainer<GltfDocument>(glb.bytes);
  assert.ok(parsed);
  const camera = readResolvedCamera(parsed.gltf.extras?.ashfox?.camera);
  assert.deepEqual(camera, product.camera);
  const lineage = delivered.lineageTemplate;
  assert.ok(lineage);
  assert.equal(lineage.closureHash, prepared.project.build.closureHash);
  assert.equal(lineage.buildKey, prepared.project.build.buildKey);
  const kind = modelPerformanceKind(product.model.profile);
  const performance = evaluateGlbPerformance(glb.bytes, kind);
  assert.equal(performance.metrics.glbBytes, glb.bytes.byteLength);
  assert.deepEqual(delivered.performance, performance.metrics);
  const inspected = await inspect(prepared);
  assert.ok(inspected && typeof inspected === 'object' && 'performance' in inspected);
  assert.deepEqual(inspected.performance, performance);
  return { camera, lineage };
};

const assertImplicitModelCameraIdentity = async (): Promise<void> => {
  const { configuration, files, source } = fixture('models', 'tideline_heron');
  assert.ok(!source.includes('std/core/camera/presets'));
  const cameraFile = files.find((file) => file.path === CAMERA_STD_PATH);
  assert.ok(cameraFile);
  const editedSource = cameraFile.source.replace('fov: ratio = 42;', 'fov: ratio = 43;');
  assert.notEqual(editedSource, cameraFile.source);
  const before = await inspectCameraDelivery(configuration, files);
  const after = await inspectCameraDelivery(
    configuration,
    files.map((file) => (file === cameraFile ? { ...file, source: editedSource } : file)),
  );
  assert.equal(before.camera.fov, 42);
  assert.equal(after.camera.fov, 43);
  assert.notEqual(before.lineage.closureHash, after.lineage.closureHash);
  assert.notEqual(before.lineage.buildKey, after.lineage.buildKey);
  assert.equal(before.lineage.productHash, after.lineage.productHash);
};

const assertSpriteAuditOnce = async (): Promise<void> => {
  const { configuration, files } = fixture('sprites', 'seed_pouch');
  const single = [{ name: 'icon_a', format: 'png', directory: 'dist/a' }] as const;
  const pair = [
    { name: 'icon_a', format: 'png', directory: 'dist/a' },
    { name: 'icon_b', format: 'png', directory: 'dist/b' },
  ] as const;

  const oneSpy = spyStrategy(spriteDeliveryStrategy);
  try {
    const reply = await executeWorkerTask({
      kind: 'build-sprite',
      configuration,
      files,
      targets: single,
    });
    assert.ok(reply.kind === 'build-entry' && reply.productKind === 'sprite');
    assert.deepEqual(oneSpy.gateTargets, ['icon_a']);
    assert.deepEqual(oneSpy.compileTargets, ['icon_a']);
  } finally {
    oneSpy.restore();
  }

  const twoSpy = spyStrategy(spriteDeliveryStrategy);
  let pairReply: Awaited<ReturnType<typeof executeWorkerTask>>;
  try {
    pairReply = await executeWorkerTask({
      kind: 'build-sprite',
      configuration,
      files,
      targets: pair,
    });
    assert.deepEqual(twoSpy.gateTargets, ['icon_a']);
    assert.deepEqual(twoSpy.compileTargets, ['icon_a', 'icon_b']);
  } finally {
    twoSpy.restore();
  }

  assert.ok(pairReply.kind === 'build-entry' && pairReply.productKind === 'sprite');
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok && compiled.products[0]?.kind === 'sprite');
  const expected = await Promise.all(
    pair.map((target) => deliverProductTarget(target, compiled.products[0]!, { buildKey: '' })),
  );
  assert.deepEqual(
    pairReply.targets.map((t) => [t.targetName, fileHashes(t.files)]),
    pair.map((t, i) => [t.name, fileHashes(expected[i]!.files)]),
  );
};

const assertVfxAuditOnce = async (): Promise<void> => {
  const { configuration, files } = fixture('vfx', 'spore_bloom');
  const pair = [
    { name: 'embers_a', format: 'glb', directory: 'dist/a' },
    { name: 'embers_b', format: 'glb', directory: 'dist/b' },
  ] as const;

  const spy = spyStrategy(vfxDeliveryStrategy);
  try {
    const reply = await executeWorkerTask({
      kind: 'build-vfx',
      configuration,
      files,
      targets: pair,
    });
    assert.ok(reply.kind === 'build-entry' && reply.productKind === 'vfx');
    assert.deepEqual(spy.gateTargets, ['embers_a']);
    assert.deepEqual(spy.compileTargets, ['embers_a', 'embers_b']);
  } finally {
    spy.restore();
  }
};

const BLANK_SPRITE = `ashfox 1
sprite blank_icon {
  import "std/sprite/item/weapon" as weapon;
  profile = item;
  canvas = (64px, 64px);
  capsule dot {
    from = (31px, 31px);
    to = (33px, 33px);
    radius = 1px;
    material = weapon.steel;
    shade { form = cylinder; model = metal; light = top_left; contrast = 2; specular = 1; }
  }
}`;

const assertFailingGatesStopBeforeExport = async (): Promise<void> => {
  const modelBase = fixture('models', 'tideline_heron');
  const noProfileSource = modelBase.source.replace(/\bprofile\s*=\s*\w+\s*;/, '');
  assert.notEqual(noProfileSource, modelBase.source, 'Expected profile declaration in fixture');
  const badModel = inlineFixture('models', 'tideline_heron', noProfileSource);
  const modelSpy = spyStrategy(modelDeliveryStrategy);
  try {
    await assert.rejects(
      executeWorkerTask({
        kind: 'build-model',
        configuration: badModel.configuration,
        files: badModel.files,
        targets: [
          { name: 'first_model', format: 'glb', directory: 'dist/first' },
          { name: 'second_model', format: 'glb', directory: 'dist/second' },
        ],
      }),
      (error: unknown) =>
        error instanceof BuildFailure &&
        error.code === 'quality.profile-required' &&
        error.message.includes('first_model'),
    );
    assert.deepEqual(modelSpy.gateTargets, ['first_model']);
    assert.deepEqual(modelSpy.compileTargets, []);
  } finally {
    modelSpy.restore();
  }

  const badSprite = inlineFixture('sprites', 'blank_icon', BLANK_SPRITE);
  const spriteSpy = spyStrategy(spriteDeliveryStrategy);
  try {
    await assert.rejects(
      executeWorkerTask({
        kind: 'build-sprite',
        configuration: badSprite.configuration,
        files: badSprite.files,
        targets: [
          { name: 'first_sprite', format: 'png', directory: 'dist/first' },
          { name: 'second_sprite', format: 'png', directory: 'dist/second' },
        ],
      }),
      (error: unknown) =>
        error instanceof BuildFailure &&
        error.code === 'quality.gate' &&
        error.message.includes('first_sprite'),
    );
    assert.deepEqual(spriteSpy.gateTargets, ['first_sprite']);
    assert.deepEqual(spriteSpy.compileTargets, []);
  } finally {
    spriteSpy.restore();
  }
};

const assertPerTargetGlbBudget = async (): Promise<void> => {
  const { configuration, files } = fixture('models', 'tideline_heron');
  const modelSpy = spyStrategy(modelDeliveryStrategy);
  const budgetSpy = spyGlbBudget('over_budget_glb');
  try {
    await assert.rejects(
      executeWorkerTask({
        kind: 'build-model',
        configuration,
        files,
        targets: [
          { name: 'ok_glb', format: 'glb', directory: 'dist/ok' },
          { name: 'over_budget_glb', format: 'glb', directory: 'dist/over' },
        ],
      }),
      (error: unknown) =>
        error instanceof BuildFailure &&
        error.code === 'quality.gate' &&
        error.message.includes('over_budget_glb'),
    );
    assert.deepEqual(modelSpy.gateTargets, ['ok_glb']);
    assert.deepEqual(budgetSpy.budgetTargets, ['ok_glb', 'over_budget_glb']);
  } finally {
    modelSpy.restore();
    budgetSpy.restore();
  }
};

const _assertClosedAuditedContract = (
  audited: AuditedProductDelivery,
  product: deliveryRegistry.CompiledProduct,
  target: deliveryContract.DeliveryTarget,
): void => {
  // @ts-expect-error non-issued object cannot satisfy the nominal AuditedProductDelivery handle
  void deliverAuditedTarget({}, target, { buildKey: '' });
  // @ts-expect-error raw product wrapper cannot satisfy AuditedProductDelivery
  void deliverAuditedTarget({ product }, target, { buildKey: '' });
  const copied = { ...audited };
  // @ts-expect-error structural copy strips the private nominal brand
  void deliverAuditedTarget(copied, target, { buildKey: '' });
  const swapped = { ...audited, product };
  // @ts-expect-error structural copy with swapped product cannot satisfy AuditedProductDelivery
  void deliverAuditedTarget(swapped, target, { buildKey: '' });
  // @ts-expect-error AuditedProductDelivery is opaque and does not expose product
  void audited.product;
  // @ts-expect-error audit settings belong to prepareProductDelivery, not deliverAuditedTarget
  void deliverAuditedTarget(audited, target, { buildKey: '', settings: {} });
  const contextWithSettings: deliveryContract.DeliveryCompileContext = {
    buildKey: '',
    settings: {},
  };
  // @ts-expect-error DeliveryCompileContext carrying settings cannot be passed to deliverAuditedTarget
  void deliverAuditedTarget(audited, target, contextWithSettings);
};
void _assertClosedAuditedContract;

const assertClosedAuditedHandle = async (): Promise<void> => {
  const validFixture = fixture('sprites', 'seed_pouch');
  const validCompiled = compileDirectoryWorkspace(validFixture.configuration, validFixture.files);
  assert.ok(validCompiled.ok && validCompiled.products[0]?.kind === 'sprite');
  const validProduct = validCompiled.products[0];

  const badFixture = inlineFixture('sprites', 'blank_icon', BLANK_SPRITE);
  const badCompiled = compileDirectoryWorkspace(badFixture.configuration, badFixture.files);
  assert.ok(badCompiled.ok && badCompiled.products[0]?.kind === 'sprite');
  const badProduct = badCompiled.products[0];

  const audited = prepareProductDelivery(validProduct, 'issued_icon');
  assert.ok(Object.isFrozen(audited));
  assert.equal(Object.getPrototypeOf(audited), null);
  assert.deepEqual(Reflect.ownKeys(audited), []);
  assert.equal('product' in audited, false);
  assert.equal('constructor' in audited, false);
  assert.equal('issue' in audited, false);
  assert.equal('read' in audited, false);
  assert.equal(Reflect.get(audited, 'constructor'), undefined);
  assert.deepEqual(Object.keys(deliveryRegistry).sort(), [
    'PRODUCT_DELIVERY_REGISTRY',
    'deliverAuditedTarget',
    'deliverProductTarget',
    'prepareProductDelivery',
  ]);

  const forgedHandles: readonly unknown[] = [
    {},
    { product: badProduct },
    { ...audited },
    { ...audited, product: badProduct },
    Object.assign(Object.create(Object.getPrototypeOf(audited) as object | null), {
      product: badProduct,
    }),
    null,
  ];

  const target = { name: 'forged_icon', format: 'png' } as const;
  const spy = spyStrategy(spriteDeliveryStrategy);
  try {
    for (const forged of forgedHandles) {
      await assert.rejects(
        deliverAuditedTarget(forged as AuditedProductDelivery, target, {
          buildKey: '',
        }),
        (error: unknown) =>
          error instanceof BuildFailure &&
          error.code === 'quality.gate' &&
          error.message.includes('forged_icon'),
      );
    }
    assert.deepEqual(spy.gateTargets, []);
    assert.deepEqual(spy.compileTargets, []);

    const delivered = await deliverAuditedTarget(audited, target, {
      buildKey: '',
    });
    assert.ok(delivered.files.length > 0);
    assert.deepEqual(spy.gateTargets, []);
    assert.deepEqual(spy.compileTargets, ['forged_icon']);
  } finally {
    spy.restore();
  }
};

(async () => {
  await assertModelAuditOnce();
  await assertImplicitModelCameraIdentity();
  await assertSpriteAuditOnce();
  await assertVfxAuditOnce();
  await assertFailingGatesStopBeforeExport();
  await assertPerTargetGlbBudget();
  await assertClosedAuditedHandle();
  console.log('deliveryaudit.test.ts passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
