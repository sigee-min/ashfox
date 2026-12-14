import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  compileSpriteDocument,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  evaluateStructureQuality,
  parseSpriteSource,
  type CompiledModel,
  type ProjectDocument,
  type SpriteProduct,
} from '../../src/index';
import {
  showcaseEntryNames,
  compileShowcaseFullBenchOnly,
  sliceShowcaseWorkspaceCached,
} from '../support/showcasecache';
import { analyzeAnatomy } from '../../src/audit/model/anatomy';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import type { AuditObb } from '../../src/audit/model/primObb';
import { analyzeRasterStats } from '../../src/audit/raster/rasterStats';
import { obbsTouchWithin } from '../../src/audit/model/shearedBox';
import { analyzeSilhouettes } from '../../src/audit/model/silhouette';
import { resolveModelViewAxes } from '../../src/model/identity';
import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../src/canonicalJson';
import { coherentValue } from '../../src/compiler/program/asset/texture/cluster';
import { evalShapeSdf } from '../../src/textures/shape/sdf';
import { shapeBounds } from '../../src/compiler/sprite/shapeBounds';
import { rasterizeSdfLayer } from '../../src/compiler/sprite/shapes';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import { snapshotExportData } from '../../src/export/pipeline/dataSnapshot';
import { deepFreeze } from '../../src/immutable';
import { lexProgramSource } from '../../src/project/program/syntax/lex';
import { sha256ByteDigest, sha256Digest } from '../../src/provenance/digest';
import { findFullyOccludedCubes } from '../../src/sceneOcclusion';
import { parseSurfaceColor } from '../../src/textures/color';
import { hexToOklch, oklchToHex } from '../../src/textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../src/textures/paletteRamp';
import { rasterizeTextureSpec } from '../../src/textures/textureRecipe/raster';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const FULL_BENCH = process.env.ASHFOX_FULL_BENCH === '1';

const HOTLOOP_SLICE_TARGETS = {
  models: showcaseEntryNames('models'),
  structures: ['cliff_archive', 'kiln_hall', 'tidal_observatory'],
  sprites: ['wayfinder_dial', 'seed_pouch', 'reed_mat'],
};

const getShowcaseProducts = () =>
  FULL_BENCH
    ? compileShowcaseFullBenchOnly().products
    : sliceShowcaseWorkspaceCached(HOTLOOP_SLICE_TARGETS).products;

const toProjectDoc = (model: CompiledModel): ProjectDocument => ({
  schemaVersion: 1,
  id: model.id,
  name: model.name,
  revision: '0',
  settings: {
    forward: model.forward,
    textureResolution: {
      width: model.textureResolution[0],
      height: model.textureResolution[1],
    },
    surfacePixelDensity: 1,
    coordinateSystem: {
      up: 'y',
      handedness: 'right',
      unit: 'pixel',
      rotationUnit: 'degree',
      rotationOrder: 'xyz',
    },
  },
  scene: model.scene,
  textures: model.textures,
  animations: model.animations,
  createdAt: '',
  updatedAt: '',
});

const referenceCanonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(referenceCanonicalJson).join(',')}]`;
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return JSON.stringify(`${value.constructor.name}:${encodeBase64Bytes(bytes)}`);
  }
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => `${JSON.stringify(k)}:${referenceCanonicalJson(rec[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
};

const referenceParseColor = (value: string) => {
  const m = /^#([0-9a-f]{6})$/i.exec(value);
  if (!m) throw new RangeError('Surface colors must use exactly six hexadecimal digits (#rrggbb).');
  const hex = m[1]!;
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
};

const referenceSha256 = (bytes: Uint8Array): string =>
  `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

const verifyDigestAndCanonicalJson = (heron: CompiledModel): string => {
  const samples = [
    '',
    'a',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(128),
    'a'.repeat(5000),
    'ashfox-한글-😀-key',
    'lone-\ud800-surrogate',
  ];
  for (const s of samples) {
    const expected = referenceSha256(Buffer.from(s, 'utf8'));
    assert.equal(sha256Digest(s), expected);
    assert.equal(sha256ByteDigest(Buffer.from(s, 'utf8')), expected);
    assert.equal(sha256ByteDigest(Array.from(Buffer.from(s, 'utf8'))), expected);
  }
  const edgePayload = {
    'z"k': [1, -0, true, false, null, 'hi'],
    'a\\b': { nested: [], empty: {}, undef: [undefined] },
    '\nctrl': 'ok',
  };
  assert.equal(canonicalJsonString(edgePayload), referenceCanonicalJson(edgePayload));
  const fingerprintOnly = {
    undef: [undefined],
    nonFinite: [NaN, Infinity, -Infinity],
    bytes: new Uint8Array([7, 0, 255, 3]).subarray(1, 3),
    big: 42n,
  };
  const fingerprintText =
    '{"big":"42n","bytes":"Uint8Array:AP8=","nonFinite":[null,null,null],"undef":[undefined]}';
  assert.equal(canonicalJsonString(fingerprintOnly), fingerprintText);
  assert.equal(
    sha256Digest(canonicalJsonString(fingerprintOnly)),
    referenceSha256(Buffer.from(fingerprintText, 'utf8')),
  );
  assert.equal(canonicalJsonString(undefined), 'undefined');
  const cycle: { omit: number; self?: object } = { omit: 1 };
  cycle.self = cycle;
  assert.equal(canonicalJsonString(cycle, { omitKeys: new Set(['omit']) }), '{"self":"[cycle]"}');
  const modelJson = canonicalJsonString(heron);
  assert.equal(modelJson, referenceCanonicalJson(heron));
  const modelDigest = referenceSha256(Buffer.from(modelJson, 'utf8'));
  assert.equal(sha256Digest(modelJson), modelDigest);
  assert.equal(sha256ByteDigest(Buffer.from(modelJson, 'utf8')), modelDigest);
  return modelJson;
};

const verifyTexturesAndColors = (heron: CompiledModel): void => {
  for (const hex of ['#000000', '#FFFFFF', '#5a657a', '#ff7b00', '#12AbEf']) {
    assert.deepEqual(parseSurfaceColor(hex), referenceParseColor(hex));
    const oklch = hexToOklch(hex);
    const roundtrip = oklchToHex(oklch);
    assert.match(roundtrip, /^#[0-9a-f]{6}$/);
  }
  assert.throws(() => parseSurfaceColor('#12345'), RangeError);
  assert.throws(() => parseSurfaceColor('#12345g'), RangeError);
  assert.throws(() => parseSurfaceColor('1234567'), RangeError);
  const ramp3 = generateHueShiftedRamp('#7b93a8', 'metal');
  assert.equal(expandRampFive(ramp3).length, 5);

  const firstTex = Object.values(heron.textures)[0]!;
  if (firstTex.raster) {
    const uncachedA = rasterizeTextureSpec(firstTex.width, firstTex.height, {
      background: firstTex.raster.background,
      backgroundAlpha: firstTex.raster.backgroundAlpha,
      canvasDetails: firstTex.raster.canvasDetails,
      alphaMasks: firstTex.raster.alphaMasks,
    });
    const cachedB = rasterizeTextureSpec(firstTex.width, firstTex.height, firstTex.raster);
    assert.deepEqual(uncachedA.rgba.copy(), cachedB.rgba.copy());
  }
  const v = coherentValue([7, 13, 5], [3, 3, 3], 42, 211);
  assert.ok(v >= 0 && v <= 0xffffffff);
};

const verifyCreatureAuditAndOcclusion = (models: readonly CompiledModel[]): void => {
  for (const model of models) {
    const occluded = findFullyOccludedCubes(toProjectDoc(model));
    assert.ok(Array.isArray(occluded));
    const scene = analyzeSceneGeometry(model.scene, model.textures);
    const anatomy = analyzeAnatomy(scene);
    const raster = analyzeRasterStats(scene, model.textures);
    const silhouettes = analyzeSilhouettes(
      scene.obbs,
      scene.worldMin,
      scene.worldMax,
      resolveModelViewAxes(model.forward),
    );
    assert.ok(scene.obbs.length > 0);
    assert.ok(anatomy.structuralObbs.length > 0);
    assert.ok(raster.allFacesCovered);
    assert.ok(silhouettes.avgFillRatio > 0 && silhouettes.avgFillRatio <= 1);
    const reportA = evaluateAssetQuality({ model });
    const reportB = evaluateAssetQuality({ model });
    assert.deepEqual(reportA, reportB);
    assert.equal(reportA.pillars.length, 3);
    assert.ok(reportA.score > 0 && reportA.hardGates.length > 0);
  }
  const obbA: AuditObb = {
    nodeId: 'a',
    parentId: null,
    center: [0, 1, 0],
    half: [1, 1, 1],
    ax: [1, 0, 0],
    ay: [0, 1, 0],
    az: [0, 0, 1],
    corners: [],
    aabbMin: [-1, 0, -1],
    aabbMax: [1, 2, 1],
    volume: 8,
    angled: false,
    isPlane: false,
    solidPlane: false,
    opaque: true,
  };
  const obbB: AuditObb = {
    ...obbA,
    nodeId: 'b',
    center: [1.5, 1, 0],
    aabbMin: [0.5, 0, -1],
    aabbMax: [2.5, 2, 1],
  };
  const obbC: AuditObb = {
    ...obbA,
    nodeId: 'c',
    center: [5, 1, 0],
    aabbMin: [4, 0, -1],
    aabbMax: [6, 2, 1],
  };
  assert.equal(obbsTouchWithin(obbA, obbB, 0.75), true);
  assert.equal(obbsTouchWithin(obbA, obbC, 0.75), false);
};

const verifySnapshotLexerAndSprites = (heron: CompiledModel): void => {
  const snapped = snapshotExportData(heron, 'doc', 'snapshot failed');
  assert.equal(canonicalJsonString(snapped), canonicalJsonString(heron));
  assert.equal(Object.isFrozen(snapped), true);
  assert.notEqual(snapped, heron);
  const frozen = deepFreeze({ a: [1, { b: 2 }] });
  assert.equal(Object.isFrozen(frozen.a[1]), true);

  const heronMain = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox'),
    'utf8',
  );
  const lexed = lexProgramSource(heronMain);
  assert.equal(lexed.diagnostics.length, 0);
  assert.equal(lexed.tokens[0]?.value, 'ashfox');
  const badLex = lexProgramSource('ashfox 1\n/* unclosed');
  assert.ok(badLex.diagnostics.some((d) => d.code === 'program.unclosed-comment'));

  const itemProducts = getShowcaseProducts().filter(
    (p): p is Extract<typeof p, { kind: 'sprite' }> => p.kind === 'sprite',
  );
  assert.ok(itemProducts.length >= 3);
  for (const item of itemProducts) {
    const audit = evaluateSpriteQuality(item.sprite);
    assert.equal(audit.passed, true, `${item.entry.entryName} sprite audit`);
  }
  const polyShape = {
    kind: 'polygon' as const,
    points: [
      [4, 4],
      [12, 4],
      [12, 12],
      [4, 12],
    ] as const,
  };
  const polyBounds = shapeBounds(polyShape, 16, 16, 'x');
  const polyRes = rasterizeSdfLayer(
    (px, py) => evalShapeSdf(polyShape, px, py, 16, 16, 'x'),
    16,
    16,
    polyBounds,
  );
  assert.ok(polyRes.coverage.some((v) => v >= 0.5));
  const spriteSrc = `ashfox 1
sprite blade {
  export material steel { ramp { mode = auto; base = #7b93a8; preset = metal; } }
  export material gold { ramp { mode = auto; base = #d8a642; preset = warm; } }
  profile = item;
  canvas = (128px, 128px);
  blade blade_body {
    from = (42px, 86px); to = (112px, 16px); base_width = 18px; tip_width = 1px; belly = 2px;
    material = steel;
    shade { form = bevel; model = blade; light = top_left; contrast = 2; specular = 2; }
    grain directional { axis = diagonal; amount = 1; seed = 11; }
  }
  capsule guard {
    from = (28px, 68px); to = (60px, 100px); radius = 5px;
    material = gold;
    shade { form = round; model = gold; light = top_left; contrast = 2; specular = 1; }
  }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`;
  const parsed = parseSpriteSource(spriteSrc, 'blade.ashfox');
  const spriteDoc = {
    masks: parsed.masks,
    materials: parsed.materials,
    item: parsed.item!,
  };
  const builtA = compileSpriteDocument(spriteDoc, 'blade.ashfox');
  const builtB = compileSpriteDocument(spriteDoc, 'blade.ashfox');
  assert.equal(builtA.ok, true, builtA.ok ? '' : JSON.stringify(builtA.diagnostics));
  assert.equal(builtB.ok, true, builtB.ok ? '' : JSON.stringify(builtB.diagnostics));
  if (!builtA.ok || !builtB.ok) throw new Error('expected sprite build');
  const prodA: SpriteProduct = builtA.products[0]!;
  const prodB: SpriteProduct = builtB.products[0]!;
  assert.deepEqual(prodA.png, prodB.png);
  assert.equal(prodA.receipt.productHash, prodB.receipt.productHash);
  const spriteAuditA = evaluateSpriteQuality(prodA);
  const spriteAuditB = evaluateSpriteQuality(prodB);
  assert.deepEqual(spriteAuditA, spriteAuditB);
  assert.ok(spriteAuditA.score > 0 && spriteAuditA.pillars.length === 3);
};

const verifyStructureAudit = () => {
  const structs = getShowcaseProducts().filter(
    (p): p is Extract<typeof p, { kind: 'structure' }> => p.kind === 'structure',
  );
  for (const p of structs) {
    const rebuiltA = buildStructureBakedMesh(
      testSurfaceCatalog,
      p.structure.grid,
      p.structure.lighting,
      {},
    );
    const rebuiltB = buildStructureBakedMesh(
      testSurfaceCatalog,
      p.structure.grid,
      p.structure.lighting,
      {},
    );
    assert.deepEqual(rebuiltA, rebuiltB);
    assert.equal(rebuiltA.rawFaceCount, p.structure.bakedMesh.rawFaceCount);
    assert.equal(rebuiltA.mergedQuadCount, p.structure.bakedMesh.mergedQuadCount);
    assert.equal(rebuiltA.trimCount, p.structure.bakedMesh.trimCount);
    assert.deepEqual(rebuiltA.batches, p.structure.bakedMesh.batches);
    assert.deepEqual(rebuiltA.textures, p.structure.bakedMesh.textures);
  }
  const archive = structs.find((p) => p.entry.entryName === 'cliff_archive')?.structure;
  assert.ok(archive !== undefined);
  const report = evaluateStructureQuality(
    archive.grid,
    archive.audit.metrics.prefabUses,
    archive.lighting,
    archive.bakedMesh,
    archive.playableMeta.lights,
  );
  assert.deepEqual(report, archive.audit);
  assert.equal(report.passed, true);
  assert.ok(report.score >= 85);
  return archive;
};

const bench = (fn: () => void, fullIterations: number): number => {
  const warmup = FULL_BENCH ? 3 : 1;
  const iterations = FULL_BENCH ? fullIterations : 3;
  for (let i = 0; i < warmup; i += 1) fn();
  const t0 = performance.now();
  for (let i = 0; i < iterations; i += 1) fn();
  return Number(((performance.now() - t0) / iterations).toFixed(3));
};

const runBenchmarks = (heron: CompiledModel, vc: ReturnType<typeof verifyStructureAudit>): void => {
  const modelJson = canonicalJsonString(heron);
  const modelBytes = Buffer.from(modelJson, 'utf8');
  const heronSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox'),
    'utf8',
  );
  const lexAfter = bench(() => lexProgramSource(heronSrc), 20);
  const canonBefore = bench(() => referenceCanonicalJson(heron), 10);
  const canonAfter = bench(() => canonicalJsonString(heron), 10);
  const shaAfter = bench(() => sha256ByteDigest(modelBytes), 15);
  const auditAfter = bench(() => evaluateAssetQuality({ model: heron }), 15);
  const heronDoc = toProjectDoc(heron);
  const occAfter = bench(() => findFullyOccludedCubes(heronDoc), 20);
  const meshAfter = bench(
    () => buildStructureBakedMesh(testSurfaceCatalog, vc.grid, vc.lighting, {}),
    10,
  );
  assert.ok(canonAfter > 0 && canonBefore > 0 && lexAfter > 0 && shaAfter > 0);
  assert.ok(auditAfter > 0 && occAfter >= 0 && meshAfter > 0);
  console.log(
    `perfhotloop ok | canon ${canonBefore}->${canonAfter}ms | sha ${shaAfter}ms | audit ${auditAfter}ms | occ ${occAfter}ms | lex ${lexAfter}ms | mesh ${meshAfter}ms`,
  );
};

const main = (): void => {
  const creatureProducts = getShowcaseProducts().filter(
    (p): p is Extract<typeof p, { kind: 'model' }> => p.kind === 'model',
  );
  const models = creatureProducts.map((p) => p.model);
  const heron = creatureProducts.find((p) => p.entry.entryName === 'tideline_heron')!.model;
  verifyDigestAndCanonicalJson(heron);
  verifyTexturesAndColors(heron);
  verifyCreatureAuditAndOcclusion(models);
  verifySnapshotLexerAndSprites(heron);
  const vc = verifyStructureAudit();
  runBenchmarks(heron, vc);
};

main();
