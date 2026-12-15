import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
('use strict');
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BEDROCK_ACTOR_SOURCE } from './support/actor';
import { mock } from 'node:test';
import { openModelProject } from '../../../../packages/asset-build/src/bundle/delivery/model';
import { deliverProductTarget } from '../../../../packages/asset-build/src/bundle/delivery/registry';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';

const engine: typeof import('@ashfox/engine-core/exports/nonWorld') = require('@ashfox/engine-core/exports/nonWorld');
const hashing: typeof import('../../../../packages/engine-core/src/provenance/digest') = require('../../../../packages/engine-core/src/provenance/digest');
const composition: typeof import('../../../../packages/engine-core/src/textures/textureRecipe/composition') = require('../../../../packages/engine-core/src/textures/textureRecipe/composition');
const pngDeflate: typeof import('../../../../packages/engine-core/src/textures/textureRecipe/pngDeflate') = require('../../../../packages/engine-core/src/textures/textureRecipe/pngDeflate');
const fixturePath = 'assets/models/bedrock_actor.ashfox';
const source = BEDROCK_ACTOR_SOURCE.replace(
  'component Actor {',
  `
  resource Cap : surface_contract { chart top { layout = box; coverage = opaque; } material = opaque; }
  surface brass: Cap {
    material = opaque;
    texture atlas {
      background = bg; background_alpha = 255;
      palette { bg = #141820; trim = (#742c17, #bd7432, #efa858); }
      chart top { layout = box; fill = trim; grain = soft; roughness = 0.5; }
    }
  }
  component Actor {
    requires surface accent: Cap;`,
)
  .replace(
    'cube skull {',
    'cube cap { origin = (-3u, 24u, -3u); size = (6u, 1u, 6u); surface = accent.top; } cube skull {',
  )
  .replace('coat = skin;', 'coat = skin; accent = brass;');
const files = resolveStdLibraryFiles([{ path: fixturePath, source }]);
const { configJson: configuration } = engine.buildStandaloneWorkspace({
  entries: [{ name: 'bedrock_actor', path: fixturePath }],
  filePaths: files.map((file) => file.path),
});
const first = {
  name: 'statue',
  format: 'glb',
  directory: 'dist/statue',
} as const;
const second = { ...first, name: 'statue_alias', directory: 'dist/alias' };
const task = { kind: 'build-model' as const, configuration, files };

const raster = mock.fn(engine.rasterizeTexture);
const encode = mock.fn(engine.encodeCanonicalPng);
const budget = mock.fn(engine.evaluateGlbPerformance);
const exportProject = mock.fn(engine.exportProductionProjectResolved);
const hash = mock.fn(hashing.sha256ByteDigest);
const compose = mock.fn(composition.composeTextureRaster);
const deflate = mock.fn(pngDeflate.zlibDeflateFixed);

const resetCounts = () => {
  raster.mock.resetCalls();
  encode.mock.resetCalls();
  budget.mock.resetCalls();
  exportProject.mock.resetCalls();
  hash.mock.resetCalls();
  compose.mock.resetCalls();
  deflate.mock.resetCalls();
};

const assertTextureCounts = (count: number) => {
  assert.equal(raster.mock.callCount(), count, 'one canonical raster lookup per texture');
  assert.equal(encode.mock.callCount(), count, 'one canonical PNG encode per texture');
  assert.equal(new Set(raster.mock.calls.map((call) => call.arguments[1].source.key)).size, count);
};

const assertSameGlb = (
  a: readonly { path: string; bytes: Uint8Array }[],
  b: readonly { path: string; bytes: Uint8Array }[],
) => {
  const left = a.find((f) => f.path.endsWith('.glb'));
  const right = b.find((f) => f.path.endsWith('.glb'));
  assert.ok(left && right);
  assert.equal(Buffer.compare(left.bytes, right.bytes), 0);
  assert.notEqual(left.bytes.buffer, right.bytes.buffer);
};

const assertWorkerAliases = async () => {
  resetCounts();
  exportProject.mock.mockImplementationOnce((project, adapter, options) => {
    assert.equal(raster.mock.callCount(), 0, 'texture resolution is lazy');
    assert.equal(encode.mock.callCount(), 0, 'PNG encoding is lazy');
    return engineExport(project, adapter, options);
  });
  const single = await executeWorkerTask({ ...task, targets: [first] });
  assert.ok(single.kind === 'build-entry' && single.productKind === 'model');
  const document = exportProject.mock.calls[0]!.arguments[0].document;
  const count = Object.keys(document.textures).length;
  assert.ok(count >= 2, 'fixture requires multiple canonical textures');
  assertTextureCounts(count);
  assert.equal(budget.mock.callCount(), 1);

  // Independent cold worker entry: same source keys must not share the prior cache.
  resetCounts();
  const multiple = await executeWorkerTask({ ...task, targets: [first, second] });
  assert.ok(multiple.kind === 'build-entry' && multiple.productKind === 'model');
  assert.equal(multiple.targets.length, 2);
  assertTextureCounts(count);
  assert.equal(budget.mock.callCount(), 2);
  assert.equal(exportProject.mock.callCount(), 2);
  const [a, b] = exportProject.mock.calls;
  assert.notEqual(a!.arguments[0].document, document);
  assert.equal(a!.arguments[0].document, b!.arguments[0].document);
  for (const target of multiple.targets) {
    const glb = target.files.find((file) => file.path === `${target.targetName}.glb`);
    assert.ok(glb);
    const digest = `sha256:${createHash('sha256').update(glb.bytes).digest('hex')}`;
    assert.ok(
      hash.mock.calls.some((call) => call.arguments[0] === glb.bytes && call.result === digest),
      `each target hashes its own GLB: ${glb.path}`,
    );
    assertSameGlb(target.files, single.targets[0]!.files);
    assert.deepEqual(target.performance, single.targets[0]!.performance);
    assert.ok(target.performance);
  }
  assertSameGlb(multiple.targets[0]!.files, multiple.targets[1]!.files);

  // Even the resolver's raw PNG bytes are owned separately by each consumer.
  const resolveA = a!.arguments[2].resolveBlob;
  const resolveB = b!.arguments[2].resolveBlob;
  for (const texture of Object.values(a!.arguments[0].document.textures)) {
    const [left, right] = await Promise.all([resolveA(texture.source), resolveB(texture.source)]);
    assert.ok(left && right);
    assert.equal(Buffer.compare(left.bytes, right.bytes), 0);
    assert.notEqual(left.bytes.buffer, right.bytes.buffer);
    left.bytes[0] ^= 255;
    const later = await resolveA(texture.source);
    assert.ok(later);
    assert.equal(Buffer.compare(right.bytes, later.bytes), 0);
    assert.notEqual(right.bytes.buffer, later.bytes.buffer);
  }
  const ref = Object.values(a!.arguments[0].document.textures)[0]!.source;
  assert.equal(await resolveA({ ...ref, key: 'missing-canonical-texture' }), null);
  assertTextureCounts(count);
};

const assertFailureIsolation = async () => {
  const compiled = compileDirectoryWorkspace(configuration, files);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product = compiled.products[0]!;
  assert.equal(product.kind, 'model');
  const buildKey = '0'.repeat(64);
  const opened = openModelProject(product, buildKey);
  const context = { buildKey, resolveModelProject: () => opened, extractLineage: true };
  const count = Object.keys(opened.project.document.textures).length;
  resetCounts();

  // An encoder exception must not publish bytes for that texture or poison
  // a later attempt against the same sealed document.
  encode.mock.mockImplementationOnce(() => {
    throw new Error('injected encoder failure');
  });
  await assert.rejects(deliverProductTarget(first, product, context), {
    code: 'blob.read_failed',
  });
  assertTextureCounts(count);
  assert.equal(budget.mock.callCount(), 0);
  resetCounts();
  const baseline = await deliverProductTarget(first, product, context);
  assertTextureCounts(1);
  resetCounts();

  // Corrupt a cache hit before the real exporter validates its hash; the next
  // target must reject it rather than bypass verification on cached textures.
  exportProject.mock.mockImplementationOnce(async (project, adapter, options) =>
    engineExport(project, adapter, {
      ...options,
      resolveBlob: async (ref) => {
        const blob = await options.resolveBlob(ref);
        if (blob) blob.bytes[0] ^= 255;
        return blob;
      },
    }),
  );
  await assert.rejects(deliverProductTarget(second, product, context), {
    code: 'blob.content_hash_mismatch',
  });
  assertTextureCounts(0);
  assert.equal(budget.mock.callCount(), 0, 'failed resolution publishes no GLB');

  // A successful warm export still runs the GLB budget gate for its own target.
  budget.mock.mockImplementationOnce((bytes, kind, options) => {
    const report = evaluateBudget(bytes, kind, options);
    assert.ok(report.passed);
    return {
      ...report,
      passed: false,
      violations: [
        {
          metric: 'glbBytes',
          actual: report.metrics.glbBytes,
          limit: 0,
          message: 'injected budget',
        },
      ],
    };
  });
  await assert.rejects(
    deliverProductTarget(second, product, context),
    /statue_alias.*injected budget/,
  );
  assert.equal(budget.mock.callCount(), 1);
  assertTextureCounts(0);

  const recovered = await deliverProductTarget(second, product, context);
  assertSameGlb(recovered.files, baseline.files);
  assert.equal(budget.mock.callCount(), 2);
  assertTextureCounts(0);
};

const assertMinecraftMultiTargetCache = async () => {
  const actorPath = 'assets/models/bedrock_actor.ashfox';
  const actorFiles = resolveStdLibraryFiles([{ path: actorPath, source: BEDROCK_ACTOR_SOURCE }]);
  const { configJson: actorConfig } = engine.buildStandaloneWorkspace({
    entries: [{ name: 'bedrock_actor', path: actorPath }],
    filePaths: actorFiles.map((file) => file.path),
  });
  const bedrock = {
    name: 'actor_bedrock',
    format: 'bedrock' as const,
    namespace: 'ashfox',
    modelPath: 'actor',
    directory: 'dist/actor_bedrock',
  };
  const bedrockAlias = {
    ...bedrock,
    name: 'actor_bedrock_alias',
    modelPath: 'actor_alias',
    directory: 'dist/actor_bedrock_alias',
  };
  const gecko = {
    name: 'actor_gecko',
    format: 'geckolib5' as const,
    namespace: 'ashfox',
    modelPath: 'actor',
    directory: 'dist/actor_gecko',
  };

  resetCounts();
  const coldBedrock = await executeWorkerTask({
    kind: 'build-model',
    configuration: actorConfig,
    files: actorFiles,
    targets: [bedrock],
  });
  assert.ok(coldBedrock.kind === 'build-entry' && coldBedrock.productKind === 'model');
  const coldPngs = coldBedrock.targets[0]!.files.filter((file) => file.path.endsWith('.png'));
  assert.ok(coldPngs.length >= 1, 'actor fixture must emit at least one PNG texture');
  const singleTargetDeflates = deflate.mock.callCount();
  assert.ok(singleTargetDeflates >= coldPngs.length, 'cold compile+export encodes once');

  // Same sealed project across Bedrock + Bedrock alias + GeckoLib5:
  // zero extra rasterization or PNG deflate work across all three Minecraft targets.
  resetCounts();
  const multi = await executeWorkerTask({
    kind: 'build-model',
    configuration: actorConfig,
    files: actorFiles,
    targets: [bedrock, bedrockAlias, gecko],
  });
  assert.ok(multi.kind === 'build-entry' && multi.productKind === 'model');
  assert.equal(multi.targets.length, 3);
  assert.equal(compose.mock.callCount(), 0, 'multi-target Minecraft skips re-rasterization');
  assert.equal(
    deflate.mock.callCount(),
    singleTargetDeflates,
    'multi-target Minecraft performs no extra PNG deflates',
  );

  // Verify warm/cold bytes match, do not alias, and target-specific paths stay intact.
  const [tBedrock, tAlias, tGecko] = multi.targets;
  const bedrockPngs = tBedrock!.files.filter((file) => file.path.endsWith('.png'));
  const aliasPngs = tAlias!.files.filter((file) => file.path.endsWith('.png'));
  const geckoPngs = tGecko!.files.filter((file) => file.path.endsWith('.png'));
  assert.equal(bedrockPngs.length, coldPngs.length);
  assert.equal(aliasPngs.length, coldPngs.length);
  assert.equal(geckoPngs.length, coldPngs.length);
  for (let i = 0; i < coldPngs.length; i += 1) {
    assert.ok(bedrockPngs[i]!.path.startsWith('textures/'));
    assert.ok(aliasPngs[i]!.path.startsWith('textures/'));
    assert.ok(geckoPngs[i]!.path.startsWith('assets/ashfox/textures/'));
    assert.equal(Buffer.compare(bedrockPngs[i]!.bytes, coldPngs[i]!.bytes), 0);
    assert.equal(Buffer.compare(aliasPngs[i]!.bytes, coldPngs[i]!.bytes), 0);
    assert.equal(Buffer.compare(geckoPngs[i]!.bytes, coldPngs[i]!.bytes), 0);
    assert.notEqual(bedrockPngs[i]!.bytes.buffer, geckoPngs[i]!.bytes.buffer);
  }

  // Repeated delivery against one sealed project reuses cached canonical bytes without re-encoding.
  const compiled = compileDirectoryWorkspace(actorConfig, actorFiles);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product = compiled.products[0]!;
  assert.equal(product.kind, 'model');
  const buildKey = '1'.repeat(64);
  const opened = openModelProject(product, buildKey);
  const context = { buildKey, resolveModelProject: () => opened, extractLineage: true };
  resetCounts();
  const warmBedrock = await deliverProductTarget(bedrock, product, context);
  const warmGecko = await deliverProductTarget(gecko, product, context);
  assert.equal(compose.mock.callCount(), 0, 'warm Minecraft targets skip rasterization');
  assert.equal(deflate.mock.callCount(), 0, 'warm Minecraft targets skip PNG deflate');
  const warmBedrockPngs = warmBedrock.files.filter((file) => file.path.endsWith('.png'));
  const warmGeckoPngs = warmGecko.files.filter((file) => file.path.endsWith('.png'));
  for (let i = 0; i < coldPngs.length; i += 1) {
    assert.equal(Buffer.compare(warmBedrockPngs[i]!.bytes, coldPngs[i]!.bytes), 0);
    assert.equal(Buffer.compare(warmGeckoPngs[i]!.bytes, coldPngs[i]!.bytes), 0);
    assert.notEqual(warmBedrockPngs[i]!.bytes.buffer, warmGeckoPngs[i]!.bytes.buffer);
  }
};

const engineExport = engine.exportProductionProjectResolved;
const evaluateBudget = engine.evaluateGlbPerformance;

const main = async () => {
  const mocks = [
    mock.getter(engine, 'rasterizeTexture', () => raster),
    mock.getter(engine, 'encodeCanonicalPng', () => encode),
    mock.getter(engine, 'evaluateGlbPerformance', () => budget),
    mock.getter(engine, 'exportProductionProjectResolved', () => exportProject),
    mock.getter(hashing, 'sha256ByteDigest', () => hash),
    mock.getter(composition, 'composeTextureRaster', () => compose),
    mock.getter(pngDeflate, 'zlibDeflateFixed', () => deflate),
  ];
  try {
    await assertWorkerAliases();
    await assertFailureIsolation();
    await assertMinecraftMultiTargetCache();
  } finally {
    mocks.forEach((getter) => getter.mock.restore());
  }
  process.stdout.write('Model entry canonical texture caching and per-target checks passed\n');
};

main().catch((error) => {
  process.stderr.write(String(error.stack) + '\n');
  process.exitCode = 1;
});
