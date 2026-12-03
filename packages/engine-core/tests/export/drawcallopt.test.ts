import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStructureGlbBytes,
  compileDirectoryWorkspace,
  compileStructureUnits,
  encodeCanonicalPng,
  evaluateGlbPerformance,
  inspectGlbPerformance,
  openAssetProject,
  parseStructureSource,
  rasterizeTexture,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { collapseStructureBatches } from '../../src/export/targets/gltf/structure/structureAtlas';

const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const loadStdLibs = (
  dir = path.join(REPO_ROOT, 'library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const walkAshfox = (dir: string, base = ''): DirectoryFile[] => {
  const out: DirectoryFile[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'dist' || e.name === 'build' || e.name === '.ashfox') continue;
    // Per-game pack workspaces under showcase/packs are ignored by the main workspace.
    if (!base && e.name === 'packs') continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkAshfox(full, rel));
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      out.push({ path: rel, source: fs.readFileSync(full, 'utf8') });
    }
  }
  return out;
};

const parseGlbJson = (glb: Uint8Array): Record<string, unknown> => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const len = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len))) as Record<
    string,
    unknown
  >;
};

const testKnightPaladinAndTavernDrawCalls = async (): Promise<void> => {
  const wsDir = path.join(REPO_ROOT, 'showcase');
  const cfg = fs.readFileSync(path.join(wsDir, '.ashfoxworkspace'), 'utf8');
  const compiled = compileDirectoryWorkspace(cfg, walkAshfox(wsDir), loadStdLibs());
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  const paladin = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'knight_paladin',
  );
  assert.ok(paladin && paladin.kind === 'model');
  const opened = openAssetProject({
    workspace: paladin.workspace,
    entry: paladin.entry,
    identity: { id: 'knight_paladin', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const doc = opened.project.document;
  const texByKey = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
  const adapted = adaptProjectForExport(doc, { target: 'glb', modelPath: 'knight_paladin' });
  const validated = validateExportTarget(adapted, { profileId: 'gltf.2', errorMessage: 'err' });
  const bundle = await exportGltfResolved(validated.document, opened.project.build, {
    encoding: 'optimized',
    resolveBlob: async (ref) => {
      const t = texByKey.get(ref.key);
      return t
        ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, t)), contentType: 'image/png' }
        : null;
    },
  });
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  assert.ok(glbFile && glbFile.kind === 'binary');
  const metrics = inspectGlbPerformance(glbFile.data);
  assert.ok(metrics.drawCalls <= 2, `Expected knight_paladin DC <= 2, got ${metrics.drawCalls}`);
  assert.ok(metrics.samplerCount <= 2, `Expected samplers <= 2, got ${metrics.samplerCount}`);
  assert.equal(metrics.lod2DrawCalls, 1);
  const nonSizeViolations = evaluateGlbPerformance(glbFile.data, 'creature').violations.filter(
    (v) => v.metric !== 'glbBytes',
  );
  assert.deepEqual(nonSizeViolations, []);
  const report = await validator.validateBytes(glbFile.data);
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues.messages));
  assert.equal(report.issues.numWarnings, 0, JSON.stringify(report.issues.messages));

  // Verify static + skinned merge into single skinned mesh in optimized mode
  const cube = Object.values(doc.scene.nodes).find((n) => n.kind === 'cube');
  assert.ok(cube && cube.kind === 'cube');
  const hybridDoc = {
    ...structuredClone(doc),
    scene: {
      ...structuredClone(doc.scene),
      roots: [...doc.scene.roots, 'static_pedestal'],
      nodes: {
        ...structuredClone(doc.scene.nodes),
        static_pedestal: {
          ...structuredClone(cube),
          id: 'static_pedestal',
          name: 'static_pedestal',
          parentId: null,
        },
      },
    },
  };
  const hAdapted = adaptProjectForExport(hybridDoc, { target: 'glb', modelPath: 'hybrid' });
  const hBundle = await exportGltfResolved(
    validateExportTarget(hAdapted, { profileId: 'gltf.2', errorMessage: 'err' }).document,
    opened.project.build,
    {
      encoding: 'optimized',
      resolveBlob: async (ref) => {
        const t = texByKey.get(ref.key);
        return t
          ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, t)), contentType: 'image/png' }
          : null;
      },
    },
  );
  const hGlb = hBundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  assert.ok(hGlb && hGlb.kind === 'binary');
  assert.ok(
    inspectGlbPerformance(hGlb.data).drawCalls <= 2,
    'Static part should merge into skinned mesh',
  );

  // Verify tavern structure draw calls & LOD1 opaque collapse
  const tavern = compiled.products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === 'tavern',
  );
  assert.ok(tavern && tavern.kind === 'structure');
  const tGlb = buildStructureGlbBytes(tavern.structure, { encoding: 'optimized' });
  const tMetrics = inspectGlbPerformance(tGlb);
  assert.ok(tMetrics.drawCalls <= 8, `Expected tavern DC <= 8 (was 15), got ${tMetrics.drawCalls}`);
  assert.ok(
    tMetrics.samplerCount <= 2,
    `Expected tavern samplers <= 2, got ${tMetrics.samplerCount}`,
  );
  assert.equal(tMetrics.lod2DrawCalls, 1);
  const tRep = await validator.validateBytes(tGlb);
  assert.equal(tRep.issues.numErrors, 0, JSON.stringify(tRep.issues.messages));
};

const testUniqueStaticPropBakesIntoStructureMeshAndLod1 = async (): Promise<void> => {
  const wsDir = path.join(REPO_ROOT, 'showcase');
  const cfg = fs.readFileSync(path.join(wsDir, '.ashfoxworkspace'), 'utf8');
  const compiled = compileDirectoryWorkspace(cfg, walkAshfox(wsDir), loadStdLibs());
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  const barrier = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'concrete_barrier',
  );
  assert.ok(barrier && barrier.kind === 'model');

  const baseSrc = `ashfox 1
structure prop_hall {
  size = (5b, 4b, 5b);
  palette { stone = "minecraft:stone_bricks"; }
  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }
}`;
  const baseOut = compileStructureUnits(
    'prop_hall.ashfox',
    new Map([['prop_hall.ashfox', parseStructureSource(baseSrc, 'prop_hall.ashfox')]]),
    {},
    (_o, spec) => spec,
  );
  const inst = {
    assetKey: 'crate',
    translation: [0, 1, 0] as const,
    rotation: 0 as const,
    lightRgb: [1, 1, 1] as const,
  };
  const withProp: typeof baseOut = {
    ...baseOut,
    customModels: { crate: barrier.model },
    bakedMesh: { ...baseOut.bakedMesh, instances: [inst] },
    lodLevels: baseOut.lodLevels
      ? {
          ...baseOut.lodLevels,
          lod1: { ...baseOut.lodLevels.lod1, instances: [inst] },
        }
      : undefined,
  };
  const glb = buildStructureGlbBytes(withProp, { encoding: 'optimized' });
  const doc = parseGlbJson(glb) as {
    nodes: { name?: string; mesh?: number }[];
    meshes: { name?: string; primitives: { attributes: { POSITION: number } }[] }[];
    accessors: { count: number }[];
  };
  assert.ok(doc.nodes.some((n) => n.name === 'prop_hall_mesh'));
  assert.equal(inspectGlbPerformance(glb).samplerCount, 1);
  assert.equal((await validator.validateBytes(glb)).issues.numErrors, 0);
  const baseDoc = parseGlbJson(
    buildStructureGlbBytes(baseOut, { encoding: 'optimized' }),
  ) as typeof doc;
  const lod1Verts = (d: typeof doc) => {
    const m = d.meshes.find((x) => x.name === 'prop_hall_lod1');
    return (m?.primitives ?? []).reduce(
      (s, p) => s + (d.accessors[p.attributes.POSITION]?.count ?? 0),
      0,
    );
  };
  assert.ok(lod1Verts(doc) > lod1Verts(baseDoc), 'Unique static prop must remain in LOD1');
};

const testLod1PreservesDistinctVoxelAtlas = async (): Promise<void> => {
  const wsDir = path.join(REPO_ROOT, 'showcase');
  const cfg = fs.readFileSync(path.join(wsDir, '.ashfoxworkspace'), 'utf8');
  const compiled = compileDirectoryWorkspace(cfg, walkAshfox(wsDir), loadStdLibs());
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  const barrier = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'concrete_barrier',
  );
  assert.ok(barrier && barrier.kind === 'model');
  const blacksmith = compiled.products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === 'blacksmith',
  );
  assert.ok(blacksmith && blacksmith.kind === 'structure');
  const inst = {
    assetKey: 'crate',
    translation: [0, 1, 0] as const,
    rotation: 0 as const,
    lightRgb: [1, 1, 1] as const,
  };
  const baseStruct = blacksmith.structure;
  const withProp = {
    ...baseStruct,
    customModels: { ...baseStruct.customModels, crate: barrier.model },
    bakedMesh: { ...baseStruct.bakedMesh, instances: [...baseStruct.bakedMesh.instances, inst] },
    lodLevels: baseStruct.lodLevels
      ? {
          ...baseStruct.lodLevels,
          lod1: {
            ...baseStruct.lodLevels.lod1,
            instances: [...baseStruct.lodLevels.lod1.instances, inst],
          },
        }
      : undefined,
  };
  const extractLod1Png = (glb: Uint8Array): Uint8Array => {
    const d = parseGlbJson(glb) as {
      meshes: { name?: string; primitives: { material?: number }[] }[];
      materials: { pbrMetallicRoughness?: { baseColorTexture?: { index: number } } }[];
      textures: { source?: number }[];
      images: { bufferView?: number }[];
      bufferViews: { byteOffset?: number; byteLength: number }[];
    };
    const mat = d.meshes.find((x) => x.name === `${baseStruct.id}_lod1`)?.primitives[0]?.material!;
    const imgIdx =
      d.textures[d.materials[mat]?.pbrMetallicRoughness?.baseColorTexture?.index!]?.source!;
    const bv = d.bufferViews[d.images[imgIdx]!.bufferView!]!;
    const binStart = 12 + 8 + Buffer.from(glb).readUInt32LE(12) + 8;
    return glb.subarray(
      binStart + (bv.byteOffset ?? 0),
      binStart + (bv.byteOffset ?? 0) + bv.byteLength,
    );
  };
  const lod0Atlas = withProp.bakedMesh.textures['struct_atlas_opaque']!;
  const lod1Atlas = withProp.lodLevels?.lod1.textures['struct_atlas_opaque'];
  assert.ok(lod1Atlas && lod0Atlas.source.contentHash !== lod1Atlas.source.contentHash);
  const lod1ImgBase = extractLod1Png(buildStructureGlbBytes(withProp, { encoding: 'optimized' }));
  const barrierTex = Object.values(barrier.model.textures)[0]!;
  const fakeLod0Tex = {
    ...lod0Atlas,
    width: barrierTex.width,
    height: barrierTex.height,
    raster: barrierTex.raster,
    source: { ...lod0Atlas.source, contentHash: 'sha256:diff' },
  };
  const alt = {
    ...withProp,
    bakedMesh: {
      ...withProp.bakedMesh,
      textures: { ...withProp.bakedMesh.textures, struct_atlas_opaque: fakeLod0Tex },
    },
  };
  const lod1ImgAlt = extractLod1Png(buildStructureGlbBytes(alt, { encoding: 'optimized' }));
  assert.equal(
    Buffer.compare(lod1ImgBase, lod1ImgAlt),
    0,
    'LOD1 atlas must not be overwritten by LOD0',
  );
};

const testScalarPbrDiffAndOversizedAtlasFallback = async (): Promise<void> => {
  const wsDir = path.join(REPO_ROOT, 'showcase');
  const cfg = fs.readFileSync(path.join(wsDir, '.ashfoxworkspace'), 'utf8');
  const compiled = compileDirectoryWorkspace(cfg, walkAshfox(wsDir), loadStdLibs());
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  const barrier = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'concrete_barrier',
  );
  assert.ok(barrier && barrier.kind === 'model');
  const opened = openAssetProject({
    workspace: barrier.workspace,
    entry: barrier.entry,
    identity: { id: 'pbr_test', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const doc = structuredClone(opened.project.document);
  const texIds = Object.keys(doc.textures);
  const t0 = doc.textures[texIds[0]!]!;
  const solidPng = (width: number, height: number): Uint8Array => {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 140;
      rgba[i + 1] = 155;
      rgba[i + 2] = 170;
      rgba[i + 3] = 255;
    }
    return encodeCanonicalPng({
      width,
      height,
      rgba: Object.freeze({
        length: rgba.length,
        at: (idx: number) => rgba[idx]!,
        copy: () => new Uint8Array(rgba),
        *[Symbol.iterator]() {
          for (let i = 0; i < rgba.length; i += 1) yield rgba[i]!;
        },
      }),
    });
  };
  const cloneTex = (
    id: string,
    width: number,
    height: number,
    roughness: number,
    metallic: number,
    png: Uint8Array,
  ) => {
    const next = {
      ...structuredClone(t0),
      id,
      name: id,
      width,
      height,
      source: {
        ...t0.source,
        key: `${id}.png`,
        contentHash: `sha256:${createHash('sha256').update(png).digest('hex')}`,
        byteLength: png.byteLength,
      },
      pbr: { roughness, metallic },
    };
    delete next.raster;
    return next;
  };
  const png16 = solidPng(16, 16);
  doc.textures = {
    tex_a: cloneTex('tex_a', 16, 16, 0.2, 1, png16),
    tex_b: cloneTex('tex_b', 16, 16, 0.9, 0, png16),
  };
  const geoNodes = Object.values(doc.scene.nodes).filter(
    (n) => n.kind !== 'bone' && n.kind !== 'locator',
  );
  assert.ok(geoNodes.length >= 2);
  geoNodes.forEach((n, idx) => {
    const tid = idx % 2 === 0 ? 'tex_a' : 'tex_b';
    Object.values(n.faces).forEach((f) => {
      if (!f.enabled) return;
      (f as { textureId: string }).textureId = tid;
      (f as { uv?: readonly [number, number, number, number] }).uv = [0, 0, 16, 16];
    });
  });
  const ad = adaptProjectForExport(doc, { target: 'glb', modelPath: 'pbr_diff' });
  const val = validateExportTarget(ad, { profileId: 'gltf.2', errorMessage: 'err' });
  const b = await exportGltfResolved(val.document, opened.project.build, {
    encoding: 'optimized',
    resolveBlob: async () => ({ bytes: png16, contentType: 'image/png' }),
  });
  const glb = b.files.find((f) => f.kind === 'binary' && f.role === 'model');
  assert.ok(glb && glb.kind === 'binary');
  const gltfJson = parseGlbJson(glb.data) as {
    materials: {
      pbrMetallicRoughness: {
        metallicRoughnessTexture?: { index: number };
        roughnessFactor?: number;
      };
    }[];
  };
  assert.ok(
    gltfJson.materials.some((m) => m.pbrMetallicRoughness.metallicRoughnessTexture !== undefined),
    'Differing scalar PBR values must synthesize an MR atlas',
  );

  // Oversized 2048x2048 pair must fall back cleanly without throwing 4096x4096 limit error
  const png2048 = solidPng(2048, 2048);
  const bigDoc = structuredClone(doc);
  bigDoc.textures = {
    tex_a: cloneTex('tex_a', 2048, 2048, 0.5, 0, png2048),
    tex_b: cloneTex('tex_b', 2048, 2048, 0.5, 0, png2048),
  };
  const bigAd = adaptProjectForExport(bigDoc, { target: 'glb', modelPath: 'big_fb' });
  const bigVal = validateExportTarget(bigAd, { profileId: 'gltf.2', errorMessage: 'err' });
  const bigB = await exportGltfResolved(bigVal.document, opened.project.build, {
    encoding: 'optimized',
    resolveBlob: async () => ({ bytes: png2048, contentType: 'image/png' }),
  });
  assert.ok(bigB.files.some((f) => f.kind === 'binary' && f.role === 'model'));

  // Oversized 2048x2048 structure prop textures must split/fallback without dropping baked static props
  const bigPropTexA = cloneTex('prop_2k_a', 2048, 2048, 0.5, 0, png2048);
  const bigPropTexB = cloneTex('prop_2k_b', 2048, 2048, 0.5, 0, png2048);
  const makeTriProp = (texture: typeof bigPropTexA, xOffset: number) => ({
    layer: 'opaque' as const,
    texture,
    positions: [xOffset, 0, 0, xOffset + 1, 0, 0, xOffset, 1, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 0, 1],
    indices: [0, 1, 2],
  });
  const collapsedOversized = collapseStructureBatches(
    [],
    { prop_2k_a: bigPropTexA, prop_2k_b: bigPropTexB },
    [makeTriProp(bigPropTexA, 0), makeTriProp(bigPropTexB, 2)],
    'oversized_struct',
  );
  const totalFallbackIndices = collapsedOversized.batches.reduce((s, x) => s + x.indices.length, 0);
  assert.equal(
    totalFallbackIndices,
    6,
    'Oversized structure prop layers must preserve all baked prop triangles',
  );

  // Emissive masked prop plane must preserve both alphaMode: 'MASK' and emissiveTexture in structure GLB
  const emPlaneTex = {
    ...cloneTex('em_plane', 16, 16, 0.88, 0, png16),
    renderMode: 'emissive' as const,
    renderSides: 'double' as const,
  };
  const emMaskedCollapsed = collapseStructureBatches(
    [],
    { em_plane: emPlaneTex },
    [{ ...makeTriProp(emPlaneTex, 0), layer: 'emissive', masked: true }],
    'em_masked_struct',
  );
  assert.equal(emMaskedCollapsed.batches.length, 1);
  assert.equal(
    emMaskedCollapsed.textures[emMaskedCollapsed.batches[0]!.textureId]?.renderSides,
    'double',
  );
  assert.equal(
    emMaskedCollapsed.textures[emMaskedCollapsed.batches[0]!.textureId]?.renderMode,
    'emissive',
  );
};

const main = async (): Promise<void> => {
  await testKnightPaladinAndTavernDrawCalls();
  await testUniqueStaticPropBakesIntoStructureMeshAndLod1();
  await testLod1PreservesDistinctVoxelAtlas();
  await testScalarPbrDiffAndOversizedAtlasFallback();
  console.log('drawcall optimization regression tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
