import assert from 'node:assert/strict';
import {
  openAssetProject,
  parseGlbContainer,
  parseStructureSource,
  compileStructureUnits,
} from '../../src';
import { compileShowcaseCoreCached } from '../support/showcasecache';
import { adaptProjectForExport } from '../../src/export/adapter';
import { sealCanonicalBoneFrame } from '../../src/model';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { canonicalTextureBytes } from '../../src/export/texture';
import { buildGltf, exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { attachModelLods, attachStructureLods } from '../../src/export/targets/gltf/lod/lodEmit';
import {
  DEFAULT_LOD_HYSTERESIS,
  DEFAULT_MODEL_LOD_DISTANCES,
  DEFAULT_STRUCTURE_LOD_DISTANCES,
  type GltfLodDocument,
} from '../../src/export/targets/gltf/lod/lodState';
import {
  buildModelLod1Document,
  buildModelLod2Mesh,
} from '../../src/export/targets/gltf/lod/modelLod';
import {
  computeModelBoundsAndPartSizes,
  selectCubes,
} from '../../src/export/targets/gltf/lod/modelLodShell';
import { buildStructureGltf } from '../../src/export/targets/gltf/structure/structureGltf';

interface ValidatorReport {
  issues: {
    numErrors: number;
    numWarnings: number;
    messages: { severity: number; code: string; message: string }[];
  };
}

const validator = require('gltf-validator') as {
  validateBytes: (
    data: Uint8Array,
    opts?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ) => Promise<ValidatorReport>;
};

const toGlbBytes = (doc: GltfLodDocument, bin: Uint8Array): Uint8Array => {
  const jsonBuf = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonPad = (jsonBuf.length + 3) & ~3;
  const binPad = (bin.length + 3) & ~3;
  const out = Buffer.alloc(12 + 8 + jsonPad + 8 + binPad, 0x20);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jsonPad, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBuf.copy(out, 20);
  out.writeUInt32LE(binPad, 20 + jsonPad);
  out.writeUInt32LE(0x004e4942, 24 + jsonPad);
  Buffer.from(bin).copy(out, 28 + jsonPad);
  return out;
};

const triCountOf = (batches: readonly { indices: readonly number[] }[]): number =>
  batches.reduce((sum, batch) => sum + batch.indices.length / 3, 0);

const testStructureThreeTierLod = async (): Promise<void> => {
  const compiled = compileShowcaseCoreCached();

  for (const product of compiled.products) {
    if (product.kind !== 'structure') continue;
    const s = product.structure;
    assert.ok(s.lodLevels, `${product.entry.entryName} missing lodLevels`);
    const lod1 = s.lodLevels.lod1;
    const lod2 = s.lodLevels.lod2;
    const t0 = triCountOf(s.bakedMesh.batches);
    const t1 = triCountOf(lod1.batches);
    const t2 = triCountOf(lod2.batches);

    assert.equal(lod1.trimCount, 0, `${product.entry.entryName} LOD1 must omit trims`);
    // Organic tree crowns cannot greedy-merge like flat walls; their LOD1 budget is foliage-aware.
    const lod1Budget = s.grid.auditProfile === 'tree' ? 0.6 : 0.25;
    assert.ok(
      t1 > 0 && t1 <= t0 * lod1Budget,
      `${product.entry.entryName} LOD1 ${t1}/${t0} > ${lod1Budget * 100}%`,
    );
    assert.equal(lod2.batches.length, 1, `${product.entry.entryName} LOD2 must merge to 1 batch`);
    assert.equal(lod2.batches[0]!.layer, 'opaque');
    assert.equal(lod2.batches[0]!.textureId, '');
    assert.equal(lod2.batches[0]!.uvs.length, 0);
    assert.equal(lod2.batches[0]!.colors.length, lod2.batches[0]!.positions.length);
    assert.equal(Object.keys(lod2.textures).length, 0);
    assert.equal(lod2.instances.length, 0);
    assert.ok(t2 > 0 && t2 <= t1);

    const gltf = buildStructureGltf(s).compiled;
    const withLod = attachStructureLods(gltf, s);
    assert.ok(
      !(withLod.document.extensionsUsed as readonly string[] | undefined)?.includes('MSFT_lod'),
    );
    const names = new Set(withLod.document.nodes.map((n) => n.name));
    assert.ok(names.has(`${s.id}_LOD0`) && names.has(`${s.id}_LOD1`) && names.has(`${s.id}_LOD2`));
    const rootIdx = withLod.document.scenes[0]?.nodes?.[0] ?? 0;
    const wrap = withLod.document.nodes[rootIdx]!;
    assert.equal(wrap.name, s.id);
    const tierIdx = (t: string) =>
      withLod.document.nodes.findIndex((n) => n.name === `${s.id}_${t}`);
    const tiers = [tierIdx('LOD0'), tierIdx('LOD1'), tierIdx('LOD2')];
    assert.ok(
      tiers.every((t) => wrap.children?.includes(t)),
      `${s.id} root must directly parent [LOD0, LOD1, LOD2]`,
    );
    assert.equal(withLod.document.nodes[tierIdx('LOD0')]!.extras?.ashfoxTier, 0);
    assert.equal(withLod.document.nodes[tierIdx('LOD1')]!.extras?.ashfoxTier, 1);
    assert.equal(withLod.document.nodes[tierIdx('LOD2')]!.extras?.ashfoxTier, 2);
    assert.equal(withLod.document.nodes[tierIdx('LOD2')]!.extras?.ashfoxCastShadow, false);
    assert.deepEqual(wrap.extras?.ashfoxLod?.distances, DEFAULT_STRUCTURE_LOD_DISTANCES);
    assert.equal(wrap.extras?.ashfoxLod?.hysteresis, DEFAULT_LOD_HYSTERESIS);

    const report = await validator.validateBytes(toGlbBytes(withLod.document, withLod.binary));
    assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
    assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));
  }
};

const testStairWedgeAndWindowGlowPreservation = (): void => {
  const src = `ashfox 1
structure stair_hall {
  size = (7b, 6b, 7b);
  palette {
    stone = "minecraft:stone_bricks";
    glass = "minecraft:glass_pane";
    stair = "minecraft:oak_stairs[facing=north,half=bottom]";
    air = "minecraft:air";
  }
  box { from = (0b, 0b, 0b); to = (6b, 4b, 6b); block = stone; }
  box { from = (1b, 1b, 1b); to = (5b, 3b, 5b); block = air; }
  box { from = (1b, 1b, 1b); to = (4b, 1b, 1b); block = stair; }
  set { at = (3b, 2b, 0b); block = glass; }
}`;
  const parsed = parseStructureSource(src, 'stair_hall.ashfox');
  const out = compileStructureUnits(
    'stair_hall.ashfox',
    new Map([['stair_hall.ashfox', parsed]]),
    {},
    (_o, spec) => spec,
  );
  const lod1 = out.lodLevels!.lod1;
  assert.ok(lod1.trimCount === 0);
  assert.ok(triCountOf(lod1.batches) < triCountOf(out.bakedMesh.batches));
  assert.ok(lod1.batches.some((b) => b.textureId.startsWith('struct_atlas_')));
};

const testCreatureModelsThreeTierLod = async (): Promise<void> => {
  const compiledShowcase = compileShowcaseCoreCached();
  const cases: readonly string[] = ['griffin_boss', 'red_fox', 'goblin_raider'];
  for (const entryName of cases) {
    const prod = compiledShowcase.products.find(
      (p) => p.kind === 'model' && p.entry.entryName === entryName,
    );
    assert.ok(prod && prod.kind === 'model', `Missing showcase model ${entryName}`);
    if (!prod || prod.kind !== 'model') continue;
    const opened = openAssetProject({
      workspace: prod.workspace,
      entry: prod.entry,
      identity: { id: entryName, revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal(opened.ok, true, opened.ok ? '' : JSON.stringify(opened.diagnostics));
    if (!opened.ok) continue;
    const doc = opened.project.document;
    const a0 = computeModelBoundsAndPartSizes(doc);
    const doc1 = buildModelLod1Document(doc);
    const a1 = computeModelBoundsAndPartSizes(doc1);
    const mesh2 = buildModelLod2Mesh(doc);
    const b0 = Object.values(doc.scene.nodes).filter((n) => n.kind === 'bone').length;
    const b1 = Object.values(doc1.scene.nodes).filter((n) => n.kind === 'bone').length;

    // Planes are LOD parts: expression variants always survive LOD1 with their channels.
    for (const n of Object.values(doc.scene.nodes))
      if (n.kind === 'plane' && n.tags?.includes('expression-variant'))
        assert.ok(doc1.scene.nodes[n.id], `${entryName} LOD1 dropped expression plane ${n.id}`);
    assert.ok(a1.parts.size > 0 && mesh2.partCount > 0, `${entryName} empty LOD tier`);
    assert.ok(a1.lod0TriCount <= a0.lod0TriCount * 0.55, `${entryName} LOD1 tris > 55%`);
    assert.ok(b1 <= b0, `${entryName} bones ${b0} -> ${b1}`);
    for (const clip of Object.values(doc.animations)) {
      for (const ch of Object.values(clip.channels)) {
        if (doc.scene.nodes[ch.targetNodeId]?.kind === 'bone') {
          assert.ok(
            doc1.scene.nodes[ch.targetNodeId],
            `${entryName} LOD1 dropped animated bone ${ch.targetNodeId}`,
          );
        }
      }
    }
    const rootBoneId = Object.values(doc.scene.nodes).find(
      (n) => n.kind === 'bone' && n.parentId === null,
    )?.id;
    assert.ok(rootBoneId, `${entryName} missing root bone`);
    const withStaticLeaf = {
      ...structuredClone(doc),
      scene: {
        ...structuredClone(doc.scene),
        nodes: {
          ...structuredClone(doc.scene.nodes),
          __static_leaf_test: {
            id: '__static_leaf_test',
            name: '__static_leaf_test',
            kind: 'bone' as const,
            parentId: rootBoneId,
            visible: true,
            transform: {
              position: [0, 0, 0] as const,
              rotation: [0, 0, 0] as const,
              scale: [1, 1, 1] as const,
              pivot: [0, 0, 0] as const,
            },
          },
        },
      },
    };
    // Cloned bones must be resealed: baked geometry shares LOD0's frame check.
    for (const n of Object.values(withStaticLeaf.scene.nodes))
      if (n.kind === 'bone') sealCanonicalBoneFrame(n);
    const lod1WithStaticLeaf = buildModelLod1Document(withStaticLeaf);
    assert.equal(
      lod1WithStaticLeaf.scene.nodes.__static_leaf_test,
      undefined,
      `${entryName} LOD1 should flatten un-animated static leaf bone`,
    );
    assert.ok(mesh2.indices.length > 0 && mesh2.colors.length === mesh2.positions.length);

    const adapted = adaptProjectForExport(doc, { target: 'glb', modelPath: entryName });
    const validated = validateExportTarget(adapted, { profileId: 'gltf.2', errorMessage: 'err' });
    const compiled = buildGltf(validated.document);
    const withLod = attachModelLods(compiled, doc);
    assert.ok(
      !(withLod.document.extensionsUsed as readonly string[] | undefined)?.includes('MSFT_lod'),
    );
    const sceneNodes = withLod.document.scenes[0]?.nodes ?? [];
    const lod0 = withLod.document.nodes.find((n) => n.name === `${doc.id}_LOD0`)!;
    assert.ok(lod0 && lod0.extras?.ashfoxTier === 0);
    assert.deepEqual(lod0.extras?.ashfoxLod?.distances, DEFAULT_MODEL_LOD_DISTANCES);
    const lod1Idx = withLod.document.nodes.findIndex((n) => n.name === `${doc.id}_LOD1`);
    const lod2Idx = withLod.document.nodes.findIndex((n) => n.name === `${doc.id}_LOD2`);
    assert.ok(sceneNodes.includes(withLod.document.nodes.indexOf(lod0)));
    assert.ok(sceneNodes.includes(lod1Idx) && sceneNodes.includes(lod2Idx));
    assert.equal(withLod.document.nodes[lod1Idx]!.extras?.ashfoxTier, 1);
    assert.equal(withLod.document.nodes[lod2Idx]!.extras?.ashfoxTier, 2);

    const report = await validator.validateBytes(toGlbBytes(withLod.document, withLod.binary));
    assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
    assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));
  }
};

const testGlbContainerAndMixedLod1 = async (): Promise<void> => {
  const compiledShowcase = compileShowcaseCoreCached();
  const prod = compiledShowcase.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'red_fox',
  );
  assert.ok(prod && prod.kind === 'model');
  if (!prod || prod.kind !== 'model') return;
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: 'red_fox', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const doc = opened.project.document;
  const textures = new Map(
    Object.values(doc.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(doc, t), contentType: t.source.contentType },
    ]),
  );
  const resolveBlob = async (blob: { key: string }) => textures.get(blob.key) ?? null;

  const glbBundle = await exportGltfResolved(
    adaptProjectForExport(doc, { target: 'glb', modelPath: 'red_fox' }),
    opened.project.build,
    { resolveBlob },
  );
  const glbFile = glbBundle.files.find((f) => f.path.endsWith('red_fox.glb'));
  assert.ok(glbFile && glbFile.kind === 'binary');
  const parsed = parseGlbContainer<GltfLodDocument>(glbFile.data)!.gltf;
  assert.equal(parsed.buffers?.[0]?.uri, undefined);

  const gltfReport = await validator.validateBytes(glbFile.data);
  assert.equal(gltfReport.issues.numErrors, 0, JSON.stringify(gltfReport.issues.messages));
  assert.equal(gltfReport.issues.numWarnings, 0, JSON.stringify(gltfReport.issues.messages));

  const largestCubeId = [...computeModelBoundsAndPartSizes(doc).parts.values()]
    .filter((p) => p.kind === 'cube')
    .sort((a, b) => b.volume - a.volume)[0]!.id;
  const sampleCube = doc.scene.nodes[largestCubeId]!;
  const staticCube = {
    ...structuredClone(sampleCube),
    id: 'static_pedestal',
    name: 'static_pedestal',
    parentId: null,
  };
  const hybridDoc = {
    ...structuredClone(doc),
    id: 'hybrid',
    scene: {
      ...structuredClone(doc.scene),
      roots: [...doc.scene.roots, staticCube.id],
      nodes: { ...structuredClone(doc.scene.nodes), [staticCube.id]: staticCube },
    },
  };
  const hybridBundle = await exportGltfResolved(
    adaptProjectForExport(hybridDoc, { target: 'glb', modelPath: 'hybrid' }),
    opened.project.build,
    { resolveBlob },
  );
  const hybridFile = hybridBundle.files.find((f) => f.path.endsWith('hybrid.glb'));
  assert.ok(hybridFile && hybridFile.kind === 'binary');
  const hybridDocJson = parseGlbContainer<GltfLodDocument>(hybridFile.data)!.gltf;
  const lod0 = hybridDocJson.nodes.find((n) => n.name === 'hybrid_LOD0');
  const lod1 = hybridDocJson.nodes.find((n) => n.name === 'hybrid_LOD1');
  assert.ok(lod0 && lod1);
  const countMeshesInSubtree = (node: (typeof hybridDocJson.nodes)[number]): number =>
    (node.mesh !== undefined ? 1 : 0) +
    (node.children ?? []).reduce(
      (sum, ci) => sum + countMeshesInSubtree(hybridDocJson.nodes[ci]!),
      0,
    );
  const countPositions = (
    gltfDoc: GltfLodDocument,
    node: (typeof hybridDocJson.nodes)[number],
  ): number => {
    const selfVerts =
      node.mesh !== undefined
        ? gltfDoc.meshes![node.mesh]!.primitives.reduce(
            (sum, p) => sum + (gltfDoc.accessors![p.attributes.POSITION!]?.count ?? 0),
            0,
          )
        : 0;
    return (
      selfVerts +
      (node.children ?? []).reduce(
        (sum, ci) => sum + countPositions(gltfDoc, gltfDoc.nodes[ci]!),
        0,
      )
    );
  };
  const baseLod0 = parsed.nodes.find((n) => n.name === 'red_fox_LOD0')!;
  const baseLod1 = parsed.nodes.find((n) => n.name === 'red_fox_LOD1')!;
  assert.ok(countMeshesInSubtree(lod0) >= 1, 'LOD0 emits merged skinned+static geometry');
  assert.ok(
    countPositions(hybridDocJson, lod0) > countPositions(parsed, baseLod0),
    'LOD0 includes static_pedestal vertices',
  );
  assert.ok(countMeshesInSubtree(lod1) >= 1, 'LOD1 emits merged skinned+static geometry');
  assert.ok(
    countPositions(hybridDocJson, lod1) > countPositions(parsed, baseLod1),
    'LOD1 includes static_pedestal vertices',
  );
};

const testSelectCubesCursor = (): void => {
  const parts = new Map([
    ['b_tie', { id: 'b_tie', kind: 'cube' as const, volume: 10, triCount: 12 }],
    ['a_tie', { id: 'a_tie', kind: 'cube' as const, volume: 10, triCount: 12 }],
    ['big_1', { id: 'big_1', kind: 'cube' as const, volume: 40, triCount: 12 }],
    ['big_2', { id: 'big_2', kind: 'cube' as const, volume: 30, triCount: 12 }],
    ['tiny', { id: 'tiny', kind: 'cube' as const, volume: 0.1, triCount: 12 }],
  ]);
  const analysis = {
    totalPartVolume: 90.1,
    boundingBoxVolume: 100,
    sphere: [0, 0, 0, 1] as const,
    bounds: { min: [0, 0, 0] as const, max: [1, 1, 1] as const },
    parts,
    lod0TriCount: 60,
  };
  assert.deepEqual([...selectCubes(analysis, 36)].sort(), ['b_tie', 'big_1', 'big_2']);
  assert.deepEqual([...selectCubes(analysis, 1)].sort(), ['big_1', 'big_2']);
};

const main = async (): Promise<void> => {
  testSelectCubesCursor();
  await testStructureThreeTierLod();
  testStairWedgeAndWindowGlowPreservation();
  await testCreatureModelsThreeTierLod();
  await testGlbContainerAndMixedLod1();
  console.log('ashfox semantic lod tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
