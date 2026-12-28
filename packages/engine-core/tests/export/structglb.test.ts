import { StructureInputError } from '../../src/project/structure/contract';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildStructureBakedMesh,
  buildStructureGlbBytes,
  compileStructureUnits,
  compileProjectBundleResolved,
  decodePngBytesRgba,
  exportStructureGltfResolved,
  parseStructureSource,
  type AshfoxSettings,
  type StructureBakedMesh,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';
import { structureArchetype } from '../../src/exports/regional';
import { exportNonWorldDirectoryWorkspace } from '../../src/export/directoryCore';
import { createEvalState } from '../../src/compiler/structure/ops/evalState';
import {
  rasterizeCanopyIntoVoxels,
  rasterizeLimbIntoVoxels,
} from '../../src/compiler/structure/ops/treeVoxelWriter';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { mergeGridColliders } from '../../src/compiler/structure/meta/colliders';
import { publishReadonly } from '../../src/readonlyBuffer';
import { canonicalTextureBytes } from '../../src/export/bundle';
import type { TextureAsset } from '../../src/model';
import { sha256ByteDigest } from '../../src/provenance/digest';
import {
  applyNodeTransform,
  glbDecoderReady,
  parseGlb,
  readAccessor,
  type BufferViewCache,
  type GlbDoc,
} from '../support/glb';
import { getArtDirectionMaterial } from '../../../library/sdk/spec/artDirection';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';
import { testStructureSource } from '../support/structuresource';
import * as THREE from 'three';
import { bindWorldRootPom } from '../../../library/sdk/three/adapters/v185';
import { POM_BOUNDS_ATTRIBUTE } from '../../../library/sdk/spec/surface';
import {
  bindChunkFloraMeshes,
  deduplicateWorldMaterials,
  releaseFloraDepthMaterials,
} from '../../../library/sdk/three/core/worldFlora';
import { createPointCasterIndex } from '../../../library/sdk/three/core/shadowCasters';
import { WorldCascades } from '../../../library/sdk/three/core/worldCascades';
import { binaryFiles, exportProject } from './fixture';

const relativePosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const MULTI_LAYER_SOURCE = `ashfox 1
structure keep {
  size = (6b, 6b, 6b);
  palette { stone = stone_bricks; glass = glass; oak = oak_planks; }
  box { from = (0b, 0b, 0b); to = (5b, 0b, 5b); block = stone; }
  box { from = (0b, 1b, 0b); to = (5b, 4b, 0b); block = stone; }
  box { from = (0b, 1b, 5b); to = (5b, 4b, 5b); block = oak; }
  box { from = (2b, 2b, 0b); to = (3b, 3b, 0b); block = glass; }
}`;

const units = new Map([['keep.ashfox', parseStructureSource(MULTI_LAYER_SOURCE, 'keep.ashfox')]]);
const structure = compileStructureUnits(
  testStructureCatalog,
  'keep.ashfox',
  units,
  {},
  relativePosix,
);
{
  const source = MULTI_LAYER_SOURCE.replace('oak_planks', 'stone_bricks').replace(
    '  box',
    `
  collision oak { mode = exclude; }
  collision glass { mode = proxy; box { from = (0b,0b,0b); to = (1b,0.5b,1b); } }
  box`,
  );
  const parse = (s: string) => parseStructureSource(s, 'keep.ashfox');
  for (const key of ['absent', 'glass'])
    assert.throws(() => parse(source.replace('collision oak', 'collision ' + key)), /collision/);
  const malformed = source.replace(
    '  box',
    '  box { from = false; from = 1; } floor f { height = false; set { at = true; } } box',
  );
  assert.throws(
    () => parse(malformed),
    (error) => {
      assert.ok(error instanceof StructureInputError);
      assert.deepEqual(
        error.diagnostics.map(({ message, location }) => {
          const { start, end } = location!.span!;
          return [message, malformed.slice(start.offset, end.offset)];
        }),
        [
          ['expected unique property "from"; got from', 'from = 1;'],
          ['expected at = (x, y, z); got true', 'at = true;'],
        ],
      );
      return true;
    },
  );
  const result = compileStructureUnits(
    testStructureCatalog,
    'keep.ashfox',
    new Map([['keep.ashfox', parse(source)]]),
    {},
    relativePosix,
  );
  const boxes = result.playableMeta.colliders;
  assert.ok(!boxes.some((b) => b.to[2] > 2 && b.to[1] > 1));
  assert.ok(boxes.some((b) => b.from[0] === -1 && b.to[0] === 1 && b.to[1] === 2.5));
  assert.ok(boxes.some((b) => b.to[1] === 5));
}
const glbA = buildStructureGlbBytes(structure, { includeLods: true });
const glbB = buildStructureGlbBytes(structure, { includeLods: true });
assert.equal(Buffer.from(glbA).subarray(0, 4).toString('utf8'), 'glTF');
assert.equal(Buffer.compare(glbA, glbB), 0);
// #3371: masonry side faces align to common Y origin; ±Y uses C4 cap in the same atlas.
{
  const mat = parseGlb(glbA).doc.materials!.find((m) => m.name?.endsWith('atlas_opaque'))!;
  const rects = (mat.extras as { ashfoxTerrainArray?: { rects?: unknown[] } })?.ashfoxTerrainArray
    ?.rects;
  assert.ok(rects && rects.length >= 2, 'wall + cap packed into single atlas');
  const side = structure.bakedMesh.batches.find(
    (b) => b.textureId === 'struct_opaque_stone_bricks' || b.textureId === 'struct_atlas_opaque',
  )!;
  let checked = 0;
  for (let i = 0; i < side.positions.length; i += 3) {
    if (Math.abs(side.normals[i + 1]!) >= 0.1) continue;
    checked += 1;
    const v = side.uvs[(i / 3) * 2 + 1]!;
    assert.ok(
      Number.isFinite(v) &&
        (side.textureId !== 'struct_opaque_stone_bricks' ||
          Math.abs(v + side.positions[i + 1]!) < 1e-5),
    );
  }
  assert.ok(checked > 0);
}

registerTest(
  (async () => {
    // Digest validation fails closed before reading geometry.
    const guarded = {
      ...structure,
      get bakedMesh(): StructureProduct['bakedMesh'] {
        throw new Error('Geometry accessed before digest validation');
      },
    };
    for (const closureHash of ['sha256:abc', 'sha256:' + 'A'.repeat(64)]) {
      await assert.rejects(
        exportStructureGltfResolved(guarded, 'keep', {
          ...testStructureSource('keep'),
          closureHash: closureHash as `sha256:${string}`,
        }),
        /Structure closureHash/,
      );
    }

    const project = exportProject();
    const { document } = project;
    const base = Object.values(document.textures)[0]!;
    const resolveBlob = async () => ({
      bytes: canonicalTextureBytes(document, base),
      contentType: 'image/png' as const,
    });
    const glb = { target: 'glb', modelPath: 'wolf' } as const;
    for (const [target, root] of [
      ['glb', 'gltf'],
      ['java_block', 'resource-pack'],
      ['bedrock', 'bedrock-resource-pack-assets'],
      ['geckolib5', 'src/main/resources'],
    ] as const) {
      const adapter = target === 'glb' ? glb : { target, modelPath: 'wolf', namespace: 'demo' };
      assert.equal(
        (await compileProjectBundleResolved(project, adapter, { resolveBlob })).rootPath,
        root,
      );
    }
    await assert.rejects(
      compileProjectBundleResolved(project, glb, { resolveBlob, actions: { jump: 'absent' } }),
      /Missing animated action jump/,
    );
    const settings = { ...structure.document.settings, textureResolution: { width: 0, height: 1 } };
    await assert.rejects(
      exportStructureGltfResolved(
        { ...structure, document: { ...structure.document, settings } },
        'keep',
        testStructureSource('keep'),
      ),
      /settings\.textureResolution/,
    );

    // Conflicting bucket keys and corrupted contentHash fail closed.
    const makeTex = (id: string, bucket: string, background: string): TextureAsset => {
      const asset = {
        ...base,
        id,
        name: bucket,
        raster: { background, backgroundAlpha: 255, canvasDetails: [] },
      };
      const bytes = canonicalTextureBytes(document, asset);
      return {
        ...asset,
        source: {
          bucket,
          key: 'same.png',
          contentType: 'image/png',
          contentHash: sha256ByteDigest(bytes),
          byteLength: bytes.length,
        },
      };
    };
    const exportTextures = (...textures: TextureAsset[]) =>
      exportStructureGltfResolved(
        { ...document, textures: Object.fromEntries(textures.map((t) => [t.id, t])) },
        'bucket',
        testStructureSource('bucket'),
      );
    const red = makeTex(base.id, 'red', '#ff0000');
    const blue = makeTex('blue_atlas', 'blue', '#0000ff');
    assert.ok(binaryFiles(await exportTextures(red, blue)).some((f) => f.role === 'model'));
    await assert.rejects(
      exportTextures(red, { ...blue, source: { ...blue.source, bucket: 'red' } }),
      /Conflicting.*red\/same.png/,
    );
    await assert.rejects(
      exportTextures(red, {
        ...blue,
        source: { ...blue.source, contentHash: red.source.contentHash },
      }),
      { code: 'blob.content_hash_mismatch', assetId: blue.id },
    );

    // Block settings in structure and tree directory compilation.
    await glbDecoderReady;
    const stdLib = loadStdLibsCached();
    const readImage = (doc: GlbDoc, binBytes: Uint8Array, texIdx: number | undefined) => {
      assert.ok(texIdx !== undefined, 'missing texture index');
      const sourceIdx = doc.textures?.[texIdx]?.source;
      assert.ok(sourceIdx !== undefined, 'missing image source index');
      const bvIdx = doc.images?.[sourceIdx]?.bufferView;
      assert.ok(bvIdx !== undefined, 'missing image bufferView');
      const bv = doc.bufferViews[bvIdx]!;
      const png = binBytes.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
      const decoded = decodePngBytesRgba(png);
      assert.ok(decoded, 'failed to decode embedded GLB PNG');
      return decoded;
    };
    const inspectGlb = (glb: Uint8Array) => {
      const { doc, bin, binBytes } = parseGlb(glb);
      const bvCache: BufferViewCache = new Map();
      const materials = new Map<
        string,
        {
          base: NonNullable<ReturnType<typeof decodePngBytesRgba>>;
          normal?: NonNullable<ReturnType<typeof decodePngBytesRgba>>;
        }
      >();
      doc.materials?.forEach((mat, matIdx) => {
        if (!mat.name || mat.pbrMetallicRoughness?.baseColorTexture?.index === undefined) return;
        const base = readImage(doc, binBytes, mat.pbrMetallicRoughness.baseColorTexture.index);
        const normal =
          mat.normalTexture?.index !== undefined
            ? readImage(doc, binBytes, mat.normalTexture.index)
            : undefined;
        materials.set(mat.name, { base, normal });
      });
      return materials;
    };
    const lumaSpread = (rgba: Uint8Array) => {
      let [min, max] = [Infinity, -Infinity];
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] === 0) continue;
        const lum = 0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!;
        min = Math.min(min, lum);
        max = Math.max(max, lum);
      }
      return max - min;
    };
    const uniqueRgbCount = (rgba: Uint8Array) => {
      const seen = new Set<number>();
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] === 0) continue;
        seen.add((rgba[i]! << 16) | (rgba[i + 1]! << 8) | rgba[i + 2]!);
      }
      return seen.size;
    };
    const isFlatNormal = (rgba: Uint8Array) => {
      let seen = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] === 0) continue;
        seen += 1;
        if (rgba[i] !== 128 || rgba[i + 1] !== 128 || rgba[i + 2] !== 255) return false;
      }
      return seen > 0;
    };
    const groundStructSrc = `ashfox 1
structure ground_hall {
  import "std/structure/block/solids" as solids;
  size = (6b, 4b, 6b);
  palette { g = solids.block_grass_block; s = solids.block_stone_bricks; c = solids.block_cobblestone; }
  box { from = (0b, 0b, 0b); to = (5b, 0b, 5b); block = g; }
  box { from = (0b, 1b, 0b); to = (2b, 3b, 0b); block = s; }
  box { from = (3b, 1b, 0b); to = (5b, 3b, 0b); block = c; }
}`;
    const treeSrc = `ashfox 1
structure mini_oak {
  import "std/structure/tree/palette" as pal;
  size = (9b, 10b, 9b);
  origin_y = -2;
  seed = 131;
  traits { tags = [tree, oak]; }
  palette { bark = oak_log; leaves = pal.Oak.leaves; }
  limb { from = (4b, -1.2b, 4b); to = (4b, 5.5b, 4b); radius = 0.3; end_radius = 0.1; block = bark; }
  canopy { at = (4b, 6.2b, 4b); radii = (2.0, 1.8, 2.0); block = leaves; density = 84; hollow = 26; }
}`;
    const compileFixture = (
      entryName: string,
      source: string,
      useCache: boolean,
      wsBlocks?: Partial<AshfoxSettings['blocks']>,
      overrideBlocks?: Partial<AshfoxSettings['blocks']>,
    ) => {
      const cfg = JSON.stringify({
        libraries: [{ name: 'std' }],
        format: 'ashfox-workspace',
        version: 1,
        name: 'block_settings_test',
        packages: [
          {
            name: 'structures',
            root: 'assets/structures',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: entryName, path: `${entryName}.ashfox` }],
              modules: [],
              dependencies: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'build' },
        exports: [],
        ...(wsBlocks ? { settings: { blocks: wsBlocks } } : {}),
      });
      const compiled = exportNonWorldDirectoryWorkspace(
        cfg,
        [{ path: `assets/structures/${entryName}.ashfox`, source }],
        evaluateStructureQuality,
        useCache,
        stdLib,
        overrideBlocks ? { blocks: overrideBlocks } : undefined,
      );
      assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
      const prod = compiled.products[0]!;
      assert.equal(prod.kind, 'structure');
      return buildStructureGlbBytes(prod.structure, { includeLods: true });
    };

    const combined: Partial<AshfoxSettings['blocks']> = {
      maxColors: 2,
      noiseStrength: 0,
      normalStrength: 0,
    };
    const hallDef = compileFixture('ground_hall', groundStructSrc, true);
    const hallDefCold = compileFixture('ground_hall', groundStructSrc, false);
    assert.equal(Buffer.compare(hallDef, hallDefCold), 0, 'default ground warm vs cold');
    const hallDefMats = inspectGlb(hallDef);
    const hallAtlasDef = hallDefMats.get('ground_hall_atlas_opaque')!;
    assert.ok(
      hallAtlasDef,
      `expected ground_hall_atlas_opaque, got: ${[...hallDefMats.keys()].join(', ')}`,
    );

    const hallOvr = compileFixture('ground_hall', groundStructSrc, true, undefined, combined);
    const hallOvrCold = compileFixture('ground_hall', groundStructSrc, false, undefined, combined);
    const hallOvrWs = compileFixture('ground_hall', groundStructSrc, true, combined);
    assert.equal(Buffer.compare(hallOvr, hallOvrCold), 0, 'override ground warm vs cold');
    assert.equal(Buffer.compare(hallOvr, hallOvrWs), 0, 'workspace vs override equivalence');
    const hallOvrMats = inspectGlb(hallOvr);
    const hallAtlasOvr = hallOvrMats.get('ground_hall_atlas_opaque')!;
    assert.equal(
      isFlatNormal(hallAtlasOvr.normal!.rgba),
      true,
      'normalStrength=0 must flatten normals',
    );
    assert.equal(
      isFlatNormal(hallAtlasDef.normal!.rgba),
      false,
      'default normals must not be flat',
    );

    const treeDef = compileFixture('mini_oak', treeSrc, true);
    const treeOvr = compileFixture('mini_oak', treeSrc, true, undefined, combined);
    const treeDefMats = inspectGlb(treeDef);
    const treeOvrMats = inspectGlb(treeOvr);
    // Whole-cell faces and native cutout coverage in the delivered oak.
    {
      const { doc, bin } = parseGlb(treeDef);
      const lNode = doc.nodes.find((n) => n.name?.endsWith('_leaves'))!;
      const lPos = applyNodeTransform(
        readAccessor(
          doc,
          bin,
          doc.meshes[lNode.mesh!]!.primitives[0]!.attributes.POSITION!,
          new Map(),
        ),
        lNode,
      );
      const prim = doc.meshes[lNode.mesh!]!.primitives[0]!;
      const attrs = prim.attributes;
      const indices = readAccessor(doc, bin, prim.indices!, new Map());
      const uv = readAccessor(doc, bin, attrs.TEXCOORD_0!, new Map());
      const turns = new Set<string>();
      assert.ok(!('_LIGHT_ST' in attrs));
      assert.deepEqual(treeDef, compileFixture('mini_oak', treeSrc, false));
      const qCenters = new Set<string>();
      for (let i = 0; i < lPos.length; i += 1) {
        assert.ok(
          Math.abs(lPos[i]! * 2 - Math.round(lPos[i]! * 2)) < 0.01,
          `non-grid leaf ${lPos[i]}`,
        );
      }
      for (let q = 0; q < indices.length; q += 6) {
        const corners = [...new Set(indices.slice(q, q + 6))].sort(
          (a, b) =>
            lPos[3 * a]! - lPos[3 * b]! ||
            lPos[3 * a + 1]! - lPos[3 * b + 1]! ||
            lPos[3 * a + 2]! - lPos[3 * b + 2]!,
        );
        assert.equal(corners.length, 4);
        const k = [0, 1, 2]
          .map((a) => Math.round((lPos[corners[0]! * 3 + a]! + lPos[corners[3]! * 3 + a]!) * 2))
          .join(',');
        // Index winding distinguishes reflected UVs independently of the face normal.
        const [a, b, c] = [indices[q]! * 2, indices[q + 1]! * 2, indices[q + 2]! * 2];
        const cross =
          (uv[b]! - uv[a]!) * (uv[c + 1]! - uv[a + 1]!) -
          (uv[c]! - uv[a]!) * (uv[b + 1]! - uv[a + 1]!);
        turns.add([Math.sign(cross), ...uv.slice(a, a + 2)].join());
        assert.equal(qCenters.has(k), false, `coplanar dup leaf face at ${k}`);
        qCenters.add(k);
      }
      assert.equal(turns.size, 8);
      const leaf = treeDefMats.get('world_leaf_block')!;
      assert.equal(leaf.normal, undefined);
      const { rgba, width, height } = leaf.base;
      const us = uv.filter((_, i) => i % 2 === 0);
      const vs = uv.filter((_, i) => i % 2 === 1);
      const x0 = Math.floor(Math.min(...us) * width);
      const y0 = Math.floor(Math.min(...vs) * height);
      assert.deepEqual(
        [Math.ceil(Math.max(...us) * width) - x0, Math.ceil(Math.max(...vs) * height) - y0],
        [128, 128],
      );
      let open = 0;
      for (let y = y0; y < y0 + 128; y++)
        for (let x = x0; x < x0 + 128; x++) if (rgba[(y * width + x) * 4 + 3]! < 128) open++;
      const gaps = open / (128 * 128);
      assert.ok(gaps >= 0.04 && gaps <= 0.1, String(gaps));
    }
    const barkDef = treeDefMats.get('mini_oak_atlas_opaque')!;
    const barkOvr = treeOvrMats.get('mini_oak_atlas_opaque')!;
    assert.ok(
      barkDef && barkOvr,
      `expected bark atlas, got: ${[...treeDefMats.keys()].join(', ')}`,
    );
    assert.equal(
      isFlatNormal(barkOvr.normal!.rgba),
      true,
      'tree bark normals flat at normalStrength=0',
    );
    assert.equal(isFlatNormal(barkDef.normal!.rgba), false, 'default tree bark normals not flat');

    // Canopy hollow (0 vs 95 + determinism repeat) and connected bark growth across barriers.
    const canopySrc = (h: number) =>
      `ashfox 1\nstructure c { size = (17b, 17b, 17b); seed = 7; palette { l = oak_leaves; } canopy { at = (8b, 8b, 8b); radii = (5, 5, 5); block = l; density = 82; hollow = ${h}; droop = 0; } }`;
    const runCanopy = (h: number) =>
      compileStructureUnits(
        testStructureCatalog,
        'c.ashfox',
        new Map([['c.ashfox', parseStructureSource(canopySrc(h), 'c.ashfox')]]),
        {},
        relativePosix,
      ).grid;
    const [g0, g95a, g95b] = [runCanopy(0), runCanopy(95), runCanopy(95)];
    assert.deepEqual(g95b.voxels, g95a.voxels, 'hollow=95 must be deterministic');
    let [core0, core95] = [0, 0];
    for (let i = 0; i < 4913; i += 1) {
      const f0 = g0.voxels[i]! > 0 && g0.states[g0.voxels[i]!]!.descriptor.foliage;
      const f95 = g95a.voxels[i]! > 0 && g95a.states[g95a.voxels[i]!]!.descriptor.foliage;
      const d2 =
        ((i % 17) - 8) ** 2 + (Math.floor(i / 289) - 8) ** 2 + ((Math.floor(i / 17) % 17) - 8) ** 2;
      if (d2 < 9) [core0, core95] = [core0 + Number(f0), core95 + Number(f95)];
      else assert.equal(f95, f0, `hollow outer voxel ${i}`);
    }
    assert.ok(core95 < core0, `hollow=95 must open interior (${core95} vs ${core0})`);
    const barkUnit = {
      kind: 'structure' as const,
      id: 'b',
      imports: [],
      outputs: [],
      previews: [],
      traits: units.get('keep.ashfox')!.traits,
      params: {},
      density: units.get('keep.ashfox')!.density,
      seed: 7,
      size: [17, 17, 17] as const,
      dataVersion: 1,
      palette: {},
      prefabs: [],
      ops: [],
    };
    const dirs6 = [1, -1, 17, -17, 289, -289] as const;
    for (const [id, barrier, from, to, r, at, growX6] of [
      ['carvedAir', 'carvedAir', [3, 7, 8], [3, 8, 8], 1, [8, 8, 8], false],
      ['protectedAir', 'protectedAir', [3, 7, 8], [3, 8, 8], 1, [8, 8, 8], false],
      ['diagonal', null, [3, 6, 6], [5, 8, 8], 1.6, [8, 11, 11], true],
      ['unobstructed', null, [3, 7, 8], [3, 8, 8], 1, [8, 8, 8], true],
    ] as const) {
      const st = createEvalState(
        testStructureCatalog,
        'b.ashfox',
        new Map([['b.ashfox', barkUnit]]),
        relativePosix,
      );
      if (barrier) for (let i = 5; i < 4913; i += 17) st[barrier][i] = 1;
      rasterizeLimbIntoVoxels(st, from, to, undefined, r, r, { block: 'oak_log' }, 0);
      rasterizeCanopyIntoVoxels(st, at, [4, 4, 4], { block: 'oak_leaves' }, 0.82, 0, 0);
      const isBark = (i: number) => st.voxels[i]! > 0 && st.states[st.voxels[i]!]!.descriptor.bark;
      const seedIdx = (from[1] * 17 + from[2]) * 17 + from[0];
      const seen = new Set([seedIdx]);
      for (const q = [seedIdx]; q.length > 0;) {
        const c = q.pop()!;
        for (const s of dirs6) {
          const ni = c + s;
          if (ni < 0 || ni >= 4913 || (Math.abs(s) === 1 && Math.abs((ni % 17) - (c % 17)) !== 1))
            continue;
          if (Math.abs(s) === 17 && Math.floor(ni / 289) !== Math.floor(c / 289)) continue;
          if (!seen.has(ni) && isBark(ni)) {
            seen.add(ni);
            q.push(ni);
          }
        }
      }
      let [barkCount, hasX6] = [0, false];
      for (let i = 0; i < 4913; i += 1) {
        if (barrier && st[barrier][i]) assert.equal(st.voxels[i], -1, `${id}: intact`);
        if (isBark(i)) [barkCount, hasX6] = [barkCount + 1, hasX6 || i % 17 >= 6];
      }
      assert.equal(seen.size, barkCount, `${id}: all bark 6-connected`);
      assert.equal(hasX6, growX6, `${id}: x>=6 bark growth`);
    }

    // Independent single-field sensitivity table (including groundContrastMax on grass_block).
    const fieldCases: readonly {
      readonly name: string;
      readonly patch: Partial<AshfoxSettings['blocks']>;
      readonly check: (
        base: ReturnType<typeof inspectGlb>,
        next: ReturnType<typeof inspectGlb>,
      ) => void;
    }[] = [
      {
        name: 'maxColors',
        patch: { maxColors: 2 },
        check: (b, n) => {
          assert.ok(
            uniqueRgbCount(n.get('ground_hall_atlas_opaque')!.base.rgba) <
              uniqueRgbCount(b.get('ground_hall_atlas_opaque')!.base.rgba),
          );
        },
      },
      {
        name: 'noiseStrength',
        patch: { noiseStrength: 0 },
        check: (b, n) => {
          assert.notEqual(
            Buffer.compare(
              n.get('ground_hall_atlas_opaque')!.base.rgba,
              b.get('ground_hall_atlas_opaque')!.base.rgba,
            ),
            0,
          );
        },
      },
      {
        name: 'groundContrastMax',
        patch: { groundContrastMax: 0.02 },
        check: (b, n) => {
          assert.ok(
            lumaSpread(n.get('ground_hall_atlas_opaque')!.base.rgba) <
              lumaSpread(b.get('ground_hall_atlas_opaque')!.base.rgba),
          );
        },
      },
      {
        name: 'normalStrength',
        patch: { normalStrength: 0 },
        check: (b, n) => {
          assert.equal(isFlatNormal(n.get('ground_hall_atlas_opaque')!.normal!.rgba), true);
          assert.equal(
            Buffer.compare(
              n.get('ground_hall_atlas_opaque')!.base.rgba,
              b.get('ground_hall_atlas_opaque')!.base.rgba,
            ),
            0,
          );
        },
      },
    ];
    for (const tc of fieldCases) {
      const next = compileFixture('ground_hall', groundStructSrc, true, undefined, tc.patch);
      tc.check(hallDefMats, inspectGlb(next));
    }

    // Same-process alternation in both orders.
    const hallDefAgain = compileFixture('ground_hall', groundStructSrc, true);
    assert.equal(Buffer.compare(hallDefAgain, hallDef), 0, 'default stable after overrides');
    const n0a = compileFixture('ground_hall', groundStructSrc, true, undefined, {
      normalStrength: 0,
    });
    const n15 = compileFixture('ground_hall', groundStructSrc, true, undefined, {
      normalStrength: 1.5,
    });
    const n0b = compileFixture('ground_hall', groundStructSrc, true, undefined, {
      normalStrength: 0,
    });
    assert.equal(Buffer.compare(n0a, n0b), 0, 'equal override repeat stability');
    assert.notEqual(
      Buffer.compare(
        inspectGlb(n0a).get('ground_hall_atlas_opaque')!.normal!.rgba,
        inspectGlb(n15).get('ground_hall_atlas_opaque')!.normal!.rgba,
      ),
      0,
      'different normalStrength must differ',
    );

    // Texels per block come from the declaring pack and stay 32 on furniture, in both exports.
    const cask = `floor ground { at = 0b; height = 4b; room hall { from = (1b, 1b); size = (5b, 5b);
    kind = living; wall = f; floor = f; ceiling = f;
    interior { place cask { asset = barrel; at = (3, 1, 3); facing = south; } } }
    facade hall.east { window { at = center; size = (2b, 2b); y_offset = 1b; glass = pane; } }
    facade hall.west { window { at = center; size = (2b, 2b); y_offset = 1b; glass = pane; stained_glass_color = "#3366cc"; } } }`;
    type Relief = { reliefDepthM: number };
    const texelRows = [
      ['masonry', 'solids.block_stone_bricks', 'solids.block_cobblestone', 128, '128'],
      ['floor', 'solids.block_oak_planks', 'solids.block_spruce_planks', 128, '128'],
      ['post', 'shapes.block_oak_fence', 'shapes.block_spruce_fence', 128, '128'],
      ['log', 'trees.block_oak_log', 'trees.block_spruce_log', 128, '128'],
      ['frame', 'shapes.block_oak_trapdoor', 'shapes.block_glass_pane', 128, '128'],
      ['pack', 'pk.p_block', 'pk.p_block', 16, '16'],
      ['mixed', 'pk.p_block', 'solids.block_stone_bricks', 16, '16,128'],
      ['furniture', 'solids.block_stone_bricks', 'solids.block_cobblestone', 128, '128'],
      ['motion', 'solids.block_stone_bricks', 'solids.block_cobblestone', 128, '128'],
      ['stained', 'shapes.block_oak_trapdoor', 'shapes.block_cyan_stained_glass_pane', 128, '128'],
    ] as const;
    // The panes of these rows by their glass tile, whatever their material says of itself.
    const isPane = (name = '') => /^struct_(cutout|translucent)_(\w+_stained_)?glass$/.test(name);
    const clearGlass = getArtDirectionMaterial('glass_clear');
    const texelPack = (size: number) => `ashfox 1 module pack {
  export design p_tex : surface_texture { size = ${size}px; seed = 3; relief = 0.02; ramp = [#7a7d80, #94979a]; layers = [{ kernel = fbm; scale = 4; amount = 0.6; }]; roughness = { base = 0.8; from_height = 0; }; }
  export design p_face : surface { tiles = [p_tile]; finish = stone; relief_pattern = none; contact = stone; texture = p_tex; material = stone; flags = { architecture = true; }; }
  export design p_block : block { palette_key = p_block; form = full; surface = p_face; minecraft = "stone"; }
}`;
    const uses = (text: string) =>
      [...new Set(text.match(/\w+(?=\.)/g))]
        .map((as) => [as, as === 'barrel' ? 'std/asset/furniture' : 'std/structure/block'])
        .map(([as, dir]) => `import "${as === 'pk' ? './pack.ashfox' : `${dir}/${as}`}" as ${as};`)
        .join(' ');
    for (const [family, f, g, size, tiles] of texelRows) {
      const furnished = family === 'furniture' || family === 'motion';
      const packed = `${f} ${g}`.includes('pk.');
      const compiled = exportNonWorldDirectoryWorkspace(
        JSON.stringify({
          libraries: [{ name: 'std' }],
          format: 'ashfox-workspace',
          version: 1,
          name: 'texels',
          packages: [
            {
              name: 'structures',
              root: 'assets/structures',
              manifest: {
                format: 'ashfox-package',
                version: 1,
                entries: [{ name: 't', path: 't.ashfox' }],
                modules: packed ? [{ subpath: './pack', path: 'pack.ashfox' }] : [],
                dependencies: [],
              },
            },
          ],
          include: ['assets/**/*.ashfox'],
          ignore: [],
          build: { directory: 'build' },
          exports: [],
        }),
        [
          ...(packed ? [{ path: 'assets/structures/pack.ashfox', source: texelPack(size) }] : []),
          {
            path: 'assets/structures/t.ashfox',
            source: `ashfox 1 structure t {
  ${uses(furnished ? `${f} ${g} barrel. shapes.` : `${f} ${g}`)}
  ${family === 'motion' ? 'import "std/asset/furniture/pendant" as wick;' : ''}
  size = (7b, 5b, 7b);
  palette { f = ${f}; g = ${g}; ${furnished ? 'pane = shapes.block_glass_pane;' : ''} }
  box { from = (0b, 1b, 0b); to = (1b, 2b, 0b); block = f; }
  box { from = (4b, 1b, 0b); to = (5b, 2b, 0b); block = g; }
  ${
    family === 'furniture'
      ? cask
      : family === 'motion'
        ? cask.replace(
            'interior {',
            `interior {
    place left { asset = wick; }
    place right { asset = wick; }`,
          )
        : ''
  }
}`,
          },
        ],
        evaluateStructureQuality,
        true,
        stdLib,
      );
      assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
      const prod = compiled.products[0]!;
      assert.equal(prod.kind, 'structure');
      const glb = buildStructureGlbBytes(prod.structure, { includeLods: false });
      const alphaByMaterial = new Map<string, string | undefined>();
      {
        const { doc, bin, binBytes } = parseGlb(glb);
        if (family === 'motion') {
          const skins = doc.nodes.flatMap((node, i) => ('skin' in node ? [i] : []));
          assert.ok(
            skins.length &&
              skins.every(
                (i) =>
                  doc.scenes?.[0]?.nodes?.includes(i) &&
                  !doc.nodes.some((n) => n.children?.includes(i)),
              ),
          );
          assert.equal(doc.animations?.length, 1);
          const clip = doc.animations[0]!;
          assert.equal(clip.channels.length, 2 * clip.samplers.length);
          const targets = clip.channels.filter((c) => c.sampler === 0).map((c) => c.target.node);
          assert.equal(new Set(targets).size, 2);
          assert.ok(
            clip.samplers.some(({ output }) => {
              const values = readAccessor(doc, bin, output, new Map());
              return values.some((v, i) => v !== values[i % 3]);
            }),
          );
          continue;
        }
        const axes = new Set<number>();
        const seen = new Set<number>();
        for (const node of doc.nodes.filter((n) => n.mesh !== undefined)) {
          for (const prim of doc.meshes[node.mesh!]!.primitives) {
            const mat = doc.materials![prim.material!]!;
            alphaByMaterial.set(mat.name!, mat.alphaMode);
            if (isPane(mat.name)) {
              assert.equal(mat.alphaMode, 'BLEND');
              const pbr = mat.pbrMetallicRoughness!;
              assert.ok(!pbr.baseColorTexture && !mat.normalTexture);
              if (family !== 'stained')
                assert.deepEqual(pbr.baseColorFactor, [...clearGlass.albedoLinear, 0.0784]);
              continue;
            }
            assert.ok(mat.normalTexture && mat.pbrMetallicRoughness?.metallicRoughnessTexture);
            const image = readImage(
              doc,
              binBytes,
              mat.pbrMetallicRoughness.baseColorTexture!.index,
            );
            if (mat.alphaMode === 'BLEND') {
              const off = image.rgba.filter(
                (v, i) => i % 4 < 2 && Math.abs(v - image.rgba[i + 1]!) > 2,
              );
              assert.equal(off.length, 0, `${family}: ${mat.name} texture stays color neutral`);
            }
            const cache: BufferViewCache = new Map();
            const pos = applyNodeTransform(
              readAccessor(doc, bin, prim.attributes.POSITION!, cache),
              node,
            );
            const uv = readAccessor(doc, bin, prim.attributes.TEXCOORD_0!, cache);
            const index = readAccessor(doc, bin, prim.indices!, cache);
            const rects = (mat.extras as { ashfoxTerrainArray?: { rects: number[][] } } | undefined)
              ?.ashfoxTerrainArray?.rects;
            for (let t = 0; t < index.length; t += 3) {
              const tri = [index[t]!, index[t + 1]!, index[t + 2]!];
              // Atlas charts stay inside their own tile; furniture keeps the reference grid.
              const rect = rects?.find(([u, v, du, dv]) =>
                tri.every(
                  (i) =>
                    uv[i * 2]! >= u! - 2e-5 &&
                    uv[i * 2]! <= u! + du! + 2e-5 &&
                    uv[i * 2 + 1]! >= v! - 2e-5 &&
                    uv[i * 2 + 1]! <= v! + dv! + 2e-5,
                ),
              );
              assert.ok(rect || !rects, `${family}: chart outside every tile of ${mat.name}`);
              const texels = rect ? Math.round(rect[2]! * image.width) : 32;
              if (rect) seen.add(texels);
              tri.forEach((a, k) => {
                const b = tri[(k + 1) % 3]!;
                const d = [0, 1, 2].map((c) => pos[b * 3 + c]! - pos[a * 3 + c]!);
                const du = (uv[b * 2]! - uv[a * 2]!) * image.width;
                const dv = (uv[b * 2 + 1]! - uv[a * 2 + 1]!) * image.height;
                const off = Math.abs(Math.hypot(du, dv) - texels * Math.hypot(...d));
                assert.ok(off <= 1, `${family}: ${mat.name} edge is ${off} texels off ${texels}`);
                d.forEach((v, c) => v === 0 || axes.add(c));
              });
            }
            // One shared depth, yet no tile or its padding sinks below its own relief (alpha is height).
            type Sunk = { pomDepthM?: number; ashfoxTerrainArray?: { layers: Relief[] } };
            const { pomDepthM = 0, ashfoxTerrainArray: meta } = (mat.extras ?? {}) as Sunk;
            const mr = mat.pbrMetallicRoughness.metallicRoughnessTexture.index;
            const orm = readImage(doc, binBytes, mr);
            meta?.layers.forEach((layer, i) => {
              const size = [orm.width, orm.height];
              const [x, y, w, h] = rects![i]!.map((v, k) => Math.round(v * size[k % 2]!));
              orm.rgba.forEach((alpha, at) => {
                const [u, v] = [(at >> 2) % orm.width, Math.floor(at / 4 / orm.width)];
                if (at % 4 < 3 || u < x! - 1 || u > x! + w! || v < y! - 1 || v > y! + h!) return;
                const sunk = (1 - alpha / 255) * pomDepthM;
                assert.ok(sunk <= layer.reliefDepthM + pomDepthM / 255, `${family}: ${sunk} m`);
              });
            });
          }
        }
        assert.equal(axes.size, 3, `${family}: faces in every direction`);
        assert.equal([...seen].sort((a, b) => a - b).join(), tiles, family);
      }
      const panes = [...alphaByMaterial.keys()].filter(isPane);
      assert.equal(panes.length > 0, ['frame', 'furniture', 'stained'].includes(family));
      const casks = [...alphaByMaterial.keys()].filter((name) => name.includes('furniture'));
      assert.equal(casks.length > 0, family === 'furniture', `${family}: furniture presence`);
    }

    // Three.js finds each face's own tile in a mixed, padded atlas, in either table order.
    for (const sizes of [
      [16, 128, 32],
      [128, 32, 16],
    ]) {
      let left = 1;
      const rects = sizes.map((size) => {
        const rect = [left / 256, 1 / 256, size / 256, size / 256] as const;
        left += size + 2;
        return rect;
      });
      const faces = rects.flatMap(([x, y, w, h]) => [
        [x, y, x + w, y + h],
        [x, y, x + w / 4, y + h / 4],
        [x + w - w / 4, y + h - h / 4, x + w, y + h],
      ]);
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(faces.length * 3, 3));
      const bounds = new THREE.Uint16BufferAttribute(
        faces.flat().map((value) => Math.round(value * 65535)),
        4,
        true,
      );
      geometry.setAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase(), bounds);
      const material = new THREE.MeshStandardMaterial({ roughnessMap: new THREE.Texture() });
      material.userData = { pomDepthM: 0.02, ashfoxTerrainArray: { layers: [], rects } };
      const mesh = new THREE.Mesh(geometry, material);
      const root = new THREE.Group().add(mesh);
      bindWorldRootPom(root, root);
      const layers = [...geometry.getAttribute('ashfoxAtlasLayer').array];
      assert.deepEqual(layers, [0, 0, 0, 1, 1, 1, 2, 2, 2], `tiles ${sizes.join()}`);
    }

    // Cutaway plane must expose projecting jamb top caps while keeping in-range occluders culled.
    const jambSrc = `ashfox 1
structure jamb_cut {
  size = (7b, 6b, 7b);
  palette {
    wall = stone_bricks;
    floor = oak_planks;
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor ground {
    at = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (5b, 5b); kind = living;
      wall = wall; floor = floor; ceiling = wall;
    }
    facade hall.north {
      door { at = center; size = (1b, 2b); block = door; }
    }
  }
}`;
    const jamb = (source: string) =>
      compileStructureUnits(
        testStructureCatalog,
        'jamb_cut.ashfox',
        new Map([['jamb_cut.ashfox', parseStructureSource(source, 'jamb_cut.ashfox')]]),
        {},
        relativePosix,
      );
    for (const [fields, bad] of [
      ['at = center; repeat = 2;', 'repeat = 2;'],
      ['repeat = 2; at = center;', 'at = center;'],
      ['repeat = 0; at = center;', 'repeat = 0;'],
      ['symmetric = 1; repeat = 2;', 'repeat = 2;'],
      ['margin = 1; at = center;', 'margin = 1;'],
      ['repeat = 2; offset = 1;', 'offset = 1;'],
      ['on = hall.south;', 'on = hall.south;'],
    ] as const) {
      const source = fields.startsWith('on')
        ? jambSrc.replace('door {', fields + ' door {')
        : jambSrc.replace('at = center;', fields);
      assert.throws(
        () => jamb(source),
        (e) => {
          assert.ok(e instanceof StructureInputError);
          const { start, end } = e.detail.span!;
          return (
            e.detail.code === 'structure.syntax' && source.slice(start.offset, end.offset) === bad
          );
        },
      );
    }
    for (const [placement, xs] of [
      ['at = center', [3]],
      ['margin = 0; repeat = 2', [2, 4]],
      ['symmetric = 0', [2, 4]],
    ] as const) {
      const product = jamb(
        jambSrc
          .replace('hall.north {', 'front { on = hall.north;')
          .replace('at = center', placement),
      );
      assert.deepEqual(
        product.grid.openings.map((o) => [o.wall, o.from[0]]),
        xs.map((x) => ['north', x]),
      );
      parseGlb(buildStructureGlbBytes(product));
    }
    const jambProduct = jamb(jambSrc);
    const gate = jambSrc
      .replace('(1b, 2b)', '(2b, 2b)')
      .replace(
        'palette {',
        'palette { lid = oak_trapdoor(facing = north, half = bottom, open = false);',
      )
      .replace('floor ground {', 'set { at = (0b,0b,0b); block = lid; } floor ground {');
    const pair = jamb(gate);
    const model = structureArchetype(pair, {});
    const { doc: closed, bin: rigBin } = parseGlb(await model.glb(model.tiles.map((_, i) => i)));
    const nodes = closed.nodes.filter((n) => n.extras?.ashfoxRole === 'structure_leaf');
    assert.equal(nodes.length, 3);
    assert.deepEqual(model.leaves?.find((l) => l.axis[0] === 1)?.pivot, [8, 1.5, 14.5]);
    const slots = new Set(
      closed.meshes.flatMap((m) =>
        m.primitives.flatMap((p) =>
          Array.from(readAccessor(closed, rigBin, p.attributes.JOINTS_0!)),
        ),
      ),
    );
    assert.deepEqual(slots, new Set([0, 1, 2, 3]));
    assert.equal(pair.grid.roomRecords![0]!.openings[0]!.leafIds!.length, 2);
    assert.throws(
      () => jamb(jambSrc.replace(/oak_door\([^)]+\)/u, 'stone_bricks')),
      (error: unknown) =>
        error instanceof StructureInputError &&
        error.detail.code === 'structure.leaf' &&
        error.detail.file === 'jamb_cut.ashfox' &&
        !!error.detail.span,
    );
    const wallState = jambProduct.grid.states.findIndex((s) => s.block === 'stone_bricks');
    assert.ok(wallState > 0, 'expected stone_bricks state');
    const makeDoorGrid = (colHeight: number, opToY: number): StructureGrid => {
      const [w, h, d] = [5, 3, 3];
      const voxels = new Int32Array(w * h * d).fill(-1);
      const cell = (x: number, y: number, z: number) => (y * d + z) * w + x;
      for (let y = 0; y < colHeight; y += 1) {
        voxels[cell(1, y, 1)] = wallState;
        voxels[cell(3, y, 1)] = wallState;
      }
      for (let y = 0; y <= opToY; y += 1) voxels[cell(2, y, 1)] = 0;
      return {
        trim: jambProduct.grid.trim,
        id: 'jamb_5x3x3',
        dataVersion: jambProduct.grid.dataVersion,
        density: jambProduct.grid.density,
        seed: jambProduct.grid.seed,
        size: [w, h, d],
        states: jambProduct.grid.states,
        voxels: publishReadonly(voxels),
        customTags: new Array<string | null>(w * h * d).fill(null),
        customPlacements: [],
        floors: [],
        rooms: [],
        openings: [{ kind: 'door', room: 'r', wall: 'north', from: [2, 0, 1], to: [2, opToY, 1] }],
        sockets: [],
        hasRoofTrim: false,
        roofCount: 0,
        dormerCount: 0,
        chimneyCount: 0,
        semanticStats: {
          roomCount: 0,
          facadeCount: 0,
          stairCount: 0,
          weatheringCount: 0,
          rawSetCount: 0,
        },
      };
    };
    const collectUpCaps = (mesh: StructureBakedMesh, targetY: number, wallZ: number) => {
      const caps: { x0: number; x1: number; z0: number; z1: number }[] = [];
      for (const b of mesh.batches) {
        for (let i = 0; i < b.indices.length; i += 3) {
          const i0 = b.indices[i]!;
          const i1 = b.indices[i + 1]!;
          const i2 = b.indices[i + 2]!;
          const p = (idx: number): [number, number, number] => [
            b.positions[idx * 3]!,
            b.positions[idx * 3 + 1]!,
            b.positions[idx * 3 + 2]!,
          ];
          const [v0, v1, v2] = [p(i0), p(i1), p(i2)];
          if (Math.abs(v0[1] - targetY) > 1e-4) continue;
          if (Math.abs(v1[1] - targetY) > 1e-4 || Math.abs(v2[1] - targetY) > 1e-4) continue;
          const n0y = b.normals[i0 * 3 + 1]!;
          if (n0y < 0.99) continue;
          const z0 = Math.min(v0[2], v1[2], v2[2]);
          const z1 = Math.max(v0[2], v1[2], v2[2]);
          if (z0 >= wallZ - 1e-4) continue;
          // Verify outward (+Y) counter-clockwise triangle winding.
          const e1x = v1[0] - v0[0];
          const e1z = v1[2] - v0[2];
          const e2x = v2[0] - v0[0];
          const e2z = v2[2] - v0[2];
          const crossY = e1z * e2x - e1x * e2z;
          assert.ok(crossY > 0, `expected outward +Y winding, got crossY=${crossY}`);
          caps.push({
            x0: Math.min(v0[0], v1[0], v2[0]),
            x1: Math.max(v0[0], v1[0], v2[0]),
            z0,
            z1,
          });
        }
      }
      return caps.sort((a, b) => a.x0 - b.x0 || a.z0 - b.z0);
    };
    const assertJambCaps = (
      caps: ReturnType<typeof collectUpCaps>,
      wallZ: number,
      label: string,
    ) => {
      assert.equal(caps.length, 4, `${label}: expected 2 triangles per jamb cap (no duplicates)`);
      const left = caps.slice(0, 2);
      const right = caps.slice(2, 4);
      for (const [side, expectedX] of [
        [left, [-0.75, -0.5]],
        [right, [0.5, 0.75]],
      ] as const) {
        for (const tri of side) {
          assert.equal(tri.x0, expectedX[0], `${label}: x0`);
          assert.equal(tri.x1, expectedX[1], `${label}: x1`);
          assert.equal(tri.z0, wallZ - 0.125, `${label}: z0`);
          assert.equal(tri.z1, wallZ, `${label}: z1`);
        }
      }
    };
    const doorLighting = { size: [5, 3, 3] as const, sky: new Uint8Array(5 * 3 * 3).fill(255) };
    const bakeDoor = (colH: number, opToY: number, cutawayY: number) =>
      buildStructureBakedMesh(
        jambProduct,
        makeDoorGrid(colH, opToY),
        doorLighting,
        {},
        {
          cutawayY,
          blockSettings: jambProduct.blockSettings,
        },
      );
    const cut3Caps = collectUpCaps(bakeDoor(3, 2, 2), 2, -0.5);
    const cut2Caps = collectUpCaps(bakeDoor(2, 2, 2), 2, -0.5);
    const uncut2Caps = collectUpCaps(bakeDoor(2, 2, 3), 2, -0.5);
    const coveredCaps = collectUpCaps(bakeDoor(3, 1, 3), 2, -0.5);
    assertJambCaps(cut3Caps, -0.5, 'cut maxY=2 with 3-high columns');
    assertJambCaps(cut2Caps, -0.5, 'cut maxY=2 with 2-high columns');
    assert.deepEqual(uncut2Caps, cut2Caps, 'uncut 2-high jamb caps match cutaway');
    assert.equal(coveredCaps.length, 0, 'in-range occluded jamb top stays hidden');

    // Real compiled north-facing door cutaway caps both jamb strips; uncut keeps header coverage.
    const realCut = buildStructureBakedMesh(
      jambProduct,
      jambProduct.grid,
      jambProduct.lighting,
      jambProduct.customModels,
      { cutawayY: 2, blockSettings: jambProduct.blockSettings },
    );
    assertJambCaps(collectUpCaps(realCut, 2, -2.5), -2.5, 'real door cutaway y=2');
    assert.equal(
      collectUpCaps(jambProduct.bakedMesh, 3, -2.5).length,
      0,
      'real door uncut jamb tops stay covered beneath header',
    );

    // Multi-word slice bitset, tall vLen>64 resize, and cross-size scratch reset parity.
    const stIdx = structure.grid.states.findIndex((s) => s.block === 'stone_bricks');
    const okIdx = structure.grid.states.findIndex((s) => s.block === 'oak_planks');
    assert.ok(stIdx > 0 && okIdx > 0, 'expected stone_bricks and oak_planks states');
    const makeSparseGrid = (
      id: string,
      size: readonly [number, number, number],
      fill: (set: (x: number, y: number, z: number, v: number) => void) => void,
    ): StructureGrid => {
      const [w, h, d] = size;
      const voxels = new Int32Array(w * h * d);
      fill((x, y, z, v) => {
        voxels[(y * d + z) * w + x] = v;
      });
      return {
        ...structure.grid,
        id,
        size,
        voxels: publishReadonly(voxels),
        customTags: new Array<string | null>(w * h * d).fill(null),
        customPlacements: [],
        floors: [],
        rooms: [],
        openings: [],
        sockets: [],
      };
    };
    const bakeSparse = (grid: StructureGrid) =>
      buildStructureBakedMesh(
        structure,
        grid,
        {
          size: grid.size,
          sky: new Uint8Array(grid.size[0] * grid.size[1] * grid.size[2]).fill(255),
        },
        {},
        { blockSettings: structure.blockSettings },
      );
    const snapshotMesh = (mesh: StructureBakedMesh) => ({
      rawFaceCount: mesh.rawFaceCount,
      mergedQuadCount: mesh.mergedQuadCount,
      batches: mesh.batches.map((b) => ({
        layer: b.layer,
        textureId: b.textureId,
        positions: [...b.positions],
        normals: [...b.normals],
        uvs: [...b.uvs],
        colors: [...b.colors],
        indices: [...b.indices],
      })),
    });
    const wideGrid = makeSparseGrid('wide_70', [70, 10, 40], (set) => {
      for (let x = 0; x < 68; x += 1) {
        for (let y = 2; y <= 4; y += 1) set(x, y, 10, stIdx);
      }
      // Same rows in word 2 (u=69) starting at y=3 so clearRectRowBits on the 0..67 band must preserve them.
      for (let y = 3; y <= 4; y += 1) set(69, y, 10, okIdx);
      set(0, 0, 0, okIdx);
      set(69, 9, 39, stIdx);
    });
    const tallGrid = makeSparseGrid('tall_70', [4, 70, 4], (set) => {
      for (let y = 0; y < 70; y += 1) set(1, y, 2, y === 69 ? okIdx : stIdx);
    });
    const singleGrid = makeSparseGrid('single_40', [40, 40, 40], (set) => {
      set(27, 19, 33, stIdx);
    });
    const [wide1, tall1, single1] = [
      bakeSparse(wideGrid),
      bakeSparse(tallGrid),
      bakeSparse(singleGrid),
    ];
    const [wide2, tall2, single2] = [
      bakeSparse(wideGrid),
      bakeSparse(tallGrid),
      bakeSparse(singleGrid),
    ];
    assert.deepEqual(snapshotMesh(wide2), snapshotMesh(wide1), 'wide repeat parity after resize');
    assert.deepEqual(snapshotMesh(tall2), snapshotMesh(tall1), 'tall repeat parity after resize');
    assert.deepEqual(snapshotMesh(single2), snapshotMesh(single1), 'single repeat parity');
    // Single voxel: exactly 6 merged quads spanning [7,8] x [19,20] x [13,14].
    assert.equal(single1.rawFaceCount, 6);
    assert.equal(single1.mergedQuadCount, 6);
    assert.equal(single1.batches.length, 1);
    const sPos = single1.batches[0]!.positions;
    assert.equal(single1.batches[0]!.indices.length, 36);
    const axisRange = (pos: ArrayLike<number>, offset: number) => {
      let [lo, hi] = [Infinity, -Infinity];
      for (let i = offset; i < pos.length; i += 3) {
        lo = Math.min(lo, pos[i]!);
        hi = Math.max(hi, pos[i]!);
      }
      return [lo, hi] as const;
    };
    assert.deepEqual(axisRange(sPos, 0), [7, 8]);
    assert.deepEqual(axisRange(sPos, 1), [19, 20]);
    assert.deepEqual(axisRange(sPos, 2), [13, 14]);
    // Tall column with vLen=70 (>64) and area=280 (<=4096) keeps top oak cap at y=70.
    assert.equal(tall1.rawFaceCount, 282);
    assert.equal(tall1.mergedQuadCount, 10);
    assert.equal(Math.max(...tall1.batches.map((b) => axisRange(b.positions, 1)[1])), 70);
    // Wide multi-word grid keeps band (68x3), same-row oak strip (u=69), and both corners.
    const wideQuads = wide1.batches.reduce((n, b) => n + b.indices.length / 6, 0);
    assert.equal(wide1.rawFaceCount, 572);
    assert.equal(wide1.mergedQuadCount, 24);
    assert.equal(wideQuads, 28, 'wide multi-word packed quad count');
    assert.deepEqual(axisRange(wide1.batches[0]!.positions, 0), [-35, 35]);
    assert.deepEqual(axisRange(wide1.batches[0]!.positions, 1), [0, 10]);

    // Exposed corner pilaster tops must emit outward +Y caps at cut boundaries and room tops.
    const makePilasterGrid = (coverY4: boolean): StructureGrid => {
      const [w, h, d] = [5, 6, 5];
      const voxels = new Int32Array(w * h * d);
      const cell = (x: number, y: number, z: number) => (y * d + z) * w + x;
      for (let y = 0; y <= 4; y += 1) {
        for (let z = 1; z <= 3; z += 1) {
          for (let x = 1; x <= 3; x += 1) {
            if (x === 1 || x === 3 || z === 1 || z === 3) voxels[cell(x, y, z)] = wallState;
          }
        }
      }
      if (coverY4) {
        for (const [x, z] of [
          [0, 1],
          [4, 1],
          [0, 3],
          [4, 3],
        ] as const) {
          voxels[cell(x, 4, z)] = wallState;
        }
      }
      return {
        ...jambProduct.grid,
        id: coverY4 ? 'pilaster_5x6x5_covered' : 'pilaster_5x6x5',
        size: [w, h, d],
        voxels: publishReadonly(voxels),
        customTags: new Array<string | null>(w * h * d).fill(null),
        customPlacements: [],
        floors: [],
        rooms: [
          {
            name: 'box',
            kind: 'living',
            acousticSpace: jambProduct.grid.rooms[0]!.acousticSpace,
            from: [1, 0, 1],
            to: [3, 4, 3],
            enclosed: true,
          },
        ],
        openings: [],
        sockets: [],
      };
    };
    const pilasterLighting = { size: [5, 6, 5] as const, sky: new Uint8Array(5 * 6 * 5).fill(255) };
    const bakePilaster = (
      grid: StructureGrid,
      cutawayY: number,
      arch: 'dungeon' | 'desert' = 'dungeon',
    ) =>
      buildStructureBakedMesh(
        jambProduct,
        grid,
        pilasterLighting,
        {},
        {
          arch,
          cutawayY,
          blockSettings: jambProduct.blockSettings,
        },
      );
    const collectPilasterUpCaps = (mesh: StructureBakedMesh, targetY: number) => {
      const caps: {
        x0: number;
        x1: number;
        z0: number;
        z1: number;
        u0: number;
        u1: number;
        v0: number;
        v1: number;
        uSpan: number;
        vSpan: number;
        layer: string;
        textureId: string;
      }[] = [];
      for (const b of mesh.batches) {
        for (let i = 0; i < b.indices.length; i += 3) {
          const i0 = b.indices[i]!;
          const i1 = b.indices[i + 1]!;
          const i2 = b.indices[i + 2]!;
          const p = (idx: number): [number, number, number] => [
            b.positions[idx * 3]!,
            b.positions[idx * 3 + 1]!,
            b.positions[idx * 3 + 2]!,
          ];
          const [v0, v1, v2] = [p(i0), p(i1), p(i2)];
          if (Math.abs(v0[1] - targetY) > 1e-4) continue;
          if (Math.abs(v1[1] - targetY) > 1e-4 || Math.abs(v2[1] - targetY) > 1e-4) continue;
          if (b.normals[i0 * 3 + 1]! < 0.99) continue;
          const x0 = Math.min(v0[0], v1[0], v2[0]);
          const x1 = Math.max(v0[0], v1[0], v2[0]);
          const z0 = Math.min(v0[2], v1[2], v2[2]);
          const z1 = Math.max(v0[2], v1[2], v2[2]);
          if (x0 >= -1.5 - 1e-4 && x1 <= 1.5 + 1e-4 && z0 >= -1.5 - 1e-4 && z1 <= 1.5 + 1e-4) {
            continue;
          }
          const midX = (x0 + x1) / 2;
          const midZ = (z0 + z1) / 2;
          if (Math.abs(midX) < 1.18 || Math.abs(midZ) < 1.18) continue;
          const crossY = (v1[2] - v0[2]) * (v2[0] - v0[0]) - (v1[0] - v0[0]) * (v2[2] - v0[2]);
          assert.ok(crossY > 0, `expected outward +Y pilaster winding, got crossY=${crossY}`);
          const rawU0 = Math.min(b.uvs[i0 * 2]!, b.uvs[i1 * 2]!, b.uvs[i2 * 2]!);
          const rawU1 = Math.max(b.uvs[i0 * 2]!, b.uvs[i1 * 2]!, b.uvs[i2 * 2]!);
          const rawV0 = Math.min(b.uvs[i0 * 2 + 1]!, b.uvs[i1 * 2 + 1]!, b.uvs[i2 * 2 + 1]!);
          const rawV1 = Math.max(b.uvs[i0 * 2 + 1]!, b.uvs[i1 * 2 + 1]!, b.uvs[i2 * 2 + 1]!);
          caps.push({
            x0: Math.round(x0 * 1e4) / 1e4,
            x1: Math.round(x1 * 1e4) / 1e4,
            z0: Math.round(z0 * 1e4) / 1e4,
            z1: Math.round(z1 * 1e4) / 1e4,
            u0: Math.round(rawU0 * 1e4) / 1e4,
            u1: Math.round(rawU1 * 1e4) / 1e4,
            v0: Math.round(rawV0 * 1e4) / 1e4,
            v1: Math.round(rawV1 * 1e4) / 1e4,
            uSpan: rawU1 - rawU0,
            vSpan: rawV1 - rawV0,
            layer: b.layer,
            textureId: b.textureId,
          });
        }
      }
      return caps.sort((a, b) => a.x0 - b.x0 || a.z0 - b.z0 || a.u0 - b.u0 || a.v0 - b.v0);
    };
    const expectedPilasterRects: readonly [number, number, number, number][] = [
      [-1.6625, -1.5, -1.6625, -1.1875],
      [-1.6625, -1.5, 1.1875, 1.6625],
      [-1.5, -1.1875, -1.6625, -1.5],
      [-1.5, -1.1875, 1.5, 1.6625],
      [1.1875, 1.5, -1.6625, -1.5],
      [1.1875, 1.5, 1.5, 1.6625],
      [1.5, 1.6625, -1.6625, -1.1875],
      [1.5, 1.6625, 1.1875, 1.6625],
    ];
    const assertPilasterCaps = (caps: ReturnType<typeof collectPilasterUpCaps>, label: string) => {
      assert.equal(caps.length, 16, `${label}: expected 2 triangles per pilaster strip (8 strips)`);
      const byRect = new Map<string, number>();
      for (const c of caps) {
        const key = `${c.x0},${c.x1},${c.z0},${c.z1}`;
        byRect.set(key, (byRect.get(key) ?? 0) + 1);
      }
      assert.deepEqual(
        [...byRect.keys()].sort(),
        expectedPilasterRects.map((r) => r.join(',')).sort(),
        `${label}: exact capital strip footprints`,
      );
      for (const [key, count] of byRect) {
        assert.equal(count, 2, `${label}: no duplicate caps for ${key}`);
      }
    };
    const pilasterGrid = makePilasterGrid(false);
    const dungeonCut5Mesh = bakePilaster(pilasterGrid, 5);
    const pilasterCut3 = collectPilasterUpCaps(bakePilaster(pilasterGrid, 3), 3);
    const pilasterCut5 = collectPilasterUpCaps(dungeonCut5Mesh, 5);
    const pilasterUncut6 = collectPilasterUpCaps(bakePilaster(pilasterGrid, 6), 5);
    assertPilasterCaps(pilasterCut3, 'pilaster cutaway maxY=3');
    assertPilasterCaps(pilasterCut5, 'pilaster cutaway maxY=5');
    assert.deepEqual(pilasterCut5, pilasterUncut6, 'maxY=5 matches maxY=6 with air row above');
    assert.equal(
      collectPilasterUpCaps(dungeonCut5Mesh, 4.75).length,
      0,
      'narrower gusset_collar accent emits no exposed ledge at capLo',
    );

    const coveredPilasterGrid = makePilasterGrid(true);
    assert.equal(
      collectPilasterUpCaps(bakePilaster(coveredPilasterGrid, 6), 4).length,
      0,
      'covered pilaster join stays hidden when y=4 is in range',
    );
    assert.equal(
      collectPilasterUpCaps(bakePilaster(coveredPilasterGrid, 5), 4).length,
      0,
      'covered pilaster join stays hidden at maxY=5',
    );
    assertPilasterCaps(
      collectPilasterUpCaps(bakePilaster(coveredPilasterGrid, 4), 4),
      'pilaster cutaway maxY=4 exposes covered join',
    );

    // desert uses tie_beam_cap (d=1.6, capital d+0.6=2.2, accent d+0.8=2.4): 12 disjoint ledge strips.
    const expectedTieBeamLedgeRects: readonly [number, number, number, number][] = [
      [-1.65, -1.6375, -1.65, -1.1875],
      [-1.65, -1.6375, 1.1875, 1.65],
      [-1.6375, -1.5, -1.65, -1.6375],
      [-1.6375, -1.5, 1.6375, 1.65],
      [-1.5, -1.1875, -1.65, -1.6375],
      [-1.5, -1.1875, 1.6375, 1.65],
      [1.1875, 1.5, -1.65, -1.6375],
      [1.1875, 1.5, 1.6375, 1.65],
      [1.5, 1.6375, -1.65, -1.6375],
      [1.5, 1.6375, 1.6375, 1.65],
      [1.6375, 1.65, -1.65, -1.1875],
      [1.6375, 1.65, 1.1875, 1.65],
    ];
    const assertTieBeamLedge = (
      caps: ReturnType<typeof collectPilasterUpCaps>,
      refCap: ReturnType<typeof collectPilasterUpCaps>[number],
      label: string,
    ) => {
      assert.equal(caps.length, 24, `${label}: expected 2 triangles per ledge strip (12 strips)`);
      const byRect = new Map<string, number>();
      const rects: [number, number, number, number][] = [];
      let totalArea = 0;
      const refUScale = refCap.uSpan / (refCap.x1 - refCap.x0);
      const refVScale = refCap.vSpan / (refCap.z1 - refCap.z0);
      for (const c of caps) {
        const key = `${c.x0},${c.x1},${c.z0},${c.z1}`;
        if (!byRect.has(key)) rects.push([c.x0, c.x1, c.z0, c.z1]);
        byRect.set(key, (byRect.get(key) ?? 0) + 1);
        totalArea += ((c.x1 - c.x0) * (c.z1 - c.z0)) / 2;
        assert.equal(c.layer, refCap.layer, `${label}: ledge preserves capital layer`);
        assert.equal(c.textureId, refCap.textureId, `${label}: ledge preserves capital batch`);
        assert.ok(
          Math.abs(c.uSpan / (c.x1 - c.x0) - refUScale) < 1e-4 &&
            Math.abs(c.vSpan / (c.z1 - c.z0) - refVScale) < 1e-4,
          `${label}: ledge preserves capital UV scale`,
        );
      }
      assert.deepEqual(
        [...byRect.keys()].sort(),
        expectedTieBeamLedgeRects.map((r) => r.join(',')).sort(),
        `${label}: exact tie_beam_cap ledge footprints across all 4 corners`,
      );
      for (const [key, count] of byRect) {
        assert.equal(count, 2, `${label}: no duplicate ledge triangles for ${key}`);
      }
      for (let i = 0; i < rects.length; i += 1) {
        const a = rects[i]!;
        assert.ok(
          a[1] <= -1.6375 + 1e-5 ||
            a[0] >= 1.6375 - 1e-5 ||
            a[3] <= -1.6375 + 1e-5 ||
            a[2] >= 1.6375 - 1e-5,
          `${label}: ledge does not overlap covered capital footprint`,
        );
        for (let j = i + 1; j < rects.length; j += 1) {
          const b = rects[j]!;
          const overlap = a[0] < b[1] && a[1] > b[0] && a[2] < b[3] && a[3] > b[2];
          assert.equal(overlap, false, `${label}: ledge strips must not overlap`);
        }
      }
      const expectedArea = (4 * (2.4 * 12.4 - 2.2 * 12.2)) / 256;
      assert.ok(
        Math.abs(totalArea - expectedArea) < 1e-6,
        `${label}: exact exposed ledge area ${totalArea} vs ${expectedArea}`,
      );
    };
    const desertCut5Mesh = bakePilaster(pilasterGrid, 5, 'desert');
    const desertUncut6Mesh = bakePilaster(pilasterGrid, 6, 'desert');
    const desertCut3Mesh = bakePilaster(pilasterGrid, 3, 'desert');
    const desertRefCap = collectPilasterUpCaps(desertCut5Mesh, 5)[0]!;
    const desertLedgeCut5 = collectPilasterUpCaps(desertCut5Mesh, 4.75);
    const desertLedgeUncut6 = collectPilasterUpCaps(desertUncut6Mesh, 4.75);
    assertTieBeamLedge(desertLedgeCut5, desertRefCap, 'tie_beam_cap maxY=5');
    assert.deepEqual(
      desertLedgeCut5,
      desertLedgeUncut6,
      'tie_beam_cap maxY=5 matches maxY=6 with air row above',
    );
    assertTieBeamLedge(
      collectPilasterUpCaps(desertCut3Mesh, 2.75),
      collectPilasterUpCaps(desertCut3Mesh, 3)[0]!,
      'tie_beam_cap cutaway maxY=3',
    );
    assert.equal(
      collectPilasterUpCaps(desertCut5Mesh, 3.75).length,
      0,
      'tie_beam_cap interior shaft emits no ledge at y=3.75',
    );
    const desertCoveredCut4Mesh = bakePilaster(coveredPilasterGrid, 4, 'desert');
    assertTieBeamLedge(
      collectPilasterUpCaps(desertCoveredCut4Mesh, 3.75),
      collectPilasterUpCaps(desertCoveredCut4Mesh, 4)[0]!,
      'tie_beam_cap cutaway maxY=4 exposes ledge at y=3.75',
    );
    // #3222: stepped building, sub-voxel lantern states and open-frame collision.
    const s = (d: boolean) =>
      `ashfox 1\nstructure stepped_subvoxel { size = (15b, 14b, 12b); palette { stone = stone_bricks; plaster = oak_planks; board = spruce_planks; post = spruce_log(axis = y); glass = glass_pane; rail = oak_fence; stair = oak_stairs; slab = oak_slab(type = bottom); door = oak_door(facing = south, half = lower, hinge = left, open = false); ${d ? 'wall_rail = cobblestone_wall; lamp = lantern(hanging = true); stand = lantern(hanging = false); rod = chain; lad = ladder(facing = north);' : ''} } floor ground { at = 0b; height = 5b; room hall { from = (2b, 2b); size = (11b, 8b); kind = hall; wall = stone; floor = board; ceiling = board; frame = post; } facade hall.south { door { at = center; size = (1b, 2b); block = door; } } facade hall.east { window { at = center; size = (3b, 2b); y_offset = 1b; glass = glass; } } facade hall.west { arch { at = center; size = (3b, 3b); frame = stone; } } } floor upper { at = 5b; height = 4b; jetty_s = 1; room loft { from = (2b, 2b); size = (11b, 8b); kind = hall; wall = plaster; floor = board; ceiling = board; frame = post; } facade loft.south { window { at = center; size = (3b, 2b); y_offset = 1b; glass = glass; } } } roof { on = loft; style = gable; axis = x; overhang = 1b; stair = stair; ridge = slab; under_eave = true; } staircase { in_room = hall; style = straight; at = (5b, 4b); y_from = 0b; y_to = 5b; facing = east; stair = stair; landing = slab; rail = rail; } ${d ? 'set { at = (5b, 2b, 10b); block = stone; } set { at = (9b, 2b, 10b); block = stone; } set { at = (11b, 2b, 10b); block = stone; } set { at = (7b, 4b, 10b); block = lamp; } set { at = (5b, 2b, 11b); block = stand; } set { at = (9b, 2b, 11b); block = rod; } set { at = (11b, 2b, 11b); block = lad; } box { from = (1b, 1b, 10b); to = (3b, 1b, 10b); block = rail; } box { from = (11b, 1b, 10b); to = (13b, 1b, 10b); block = wall_rail; }' : ''} }`;
    const u = (m: string, f = new Map([['s', parseStructureSource(m, 's')]])) =>
      compileStructureUnits(testStructureCatalog, 's', f, {}, relativePosix);
    const [a, b, bare] = [s(true), s(true), s(false)].map((m) => u(m));
    const tc = (r: StructureProduct) =>
      r.lodLevels!.lod1.batches.reduce((n, t) => n + t.indices.length / 3, 0);
    const n = a.playableMeta.navigation;
    assert.deepEqual(a.playableMeta.bounds, b.playableMeta.bounds);
    const stepped = buildStructureGlbBytes(a);
    assert.equal(Buffer.compare(stepped, buildStructureGlbBytes(b)), 0);
    {
      const { doc, bin } = parseGlb(stepped);
      let sheltered = false;
      for (const mesh of doc.meshes) {
        for (const { attributes } of mesh.primitives) {
          if (attributes._SKY_EDGE === undefined) continue;
          const sky = readAccessor(doc, bin, attributes._SKY_EDGE, new Map());
          for (let i = 0; i < sky.length; i += 4) {
            const rain = sky[i + 1]!;
            assert.ok(rain === 0 || rain === 1, 'rain needs direct sky');
            if (sky[i]! > 0 && sky[i]! < 1 && rain === 0) sheltered = true;
          }
        }
      }
      assert.ok(sheltered, 'sheltered stone retains indirect sky for weathering');
    }
    assert.ok(n.walkableCellCount > 0 && n.entryCells.length > 0 && n.floorLevels.length > 1);
    assert.ok((a.bakedMesh.trimCount ?? 0) > 0 && !a.lodLevels!.lod1.trimCount && tc(a) > tc(bare));
    assert.ok(a.lodLevels!.lod1.batches.some((t) => t.layer === 'emissive' && t.indices.length));
    const ls = (h: string) =>
      a.grid.states.find((t) => t.block === 'lantern' && t.properties?.hanging === h)!;
    const [hS, stS, air] = [ls('true'), ls('false'), a.grid.states[0]!];
    const [hD, sD] = [hS.descriptor, stS.descriptor];
    assert.ok(hD.hanging && !sD.hanging && hD.boxes.length === 9 && sD.boxes.length === 8);
    assert.ok(hD.keys.includes('hanging') && sD.keys.includes('hanging'));
    const b2 = [0, 13].map((i) => ({
      ...hD.boxes[1]!,
      from: [i, 0, 0] as const,
      to: [i + 3, 16, 16] as const,
    }));
    const fd = { ...hD, passable: false, boxes: b2 };
    const [v1, st] = [publishReadonly(new Int32Array([1])), [air, { ...hS, descriptor: fd }]];
    const m = { size: [1, 1, 1] as const, voxels: v1, customTags: [null], states: st };
    const fg: StructureGrid = Object.assign({}, a.grid, m);
    const mc = mergeGridColliders(fg, [air.descriptor, fd], false).length;
    assert.equal(mc, 2);
    {
      // V3 #3344: cutout depth parity, cache separation, dedup keys, point-caster & CSM dirtyMask.
      const tex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const [geo, clk] = [new THREE.BoxGeometry(), { value: 0 }];
      const mk = (
        name: string,
        sway: boolean,
        alpha: number,
        sss: number,
        shadowSide: THREE.Side | null,
      ) =>
        Object.assign(
          new THREE.MeshStandardMaterial({ name, map: tex, alphaTest: alpha, shadowSide }),
          {
            userData: {
              ashfoxFlora: { windSway: sway },
              ashfoxSss: { grid: [1, 1], transmission: [sss] },
            },
          },
        );
      const ms = [
        mk('world_leaf_block', false, 0.5, 0.3, THREE.DoubleSide),
        mk('world_scatter', true, 0.5, 0.3, THREE.DoubleSide),
        mk('world_leaf_block', true, 0.5, 0.3, THREE.DoubleSide),
      ].map((m) => new THREE.Mesh(geo, m));
      for (const m of ms) bindChunkFloraMeshes(m, clk, new Map());
      const dLeaf = ms[0]!.customDepthMaterial!;
      assert.ok(dLeaf && dLeaf.alphaTest === 0.5 && dLeaf.shadowSide === THREE.DoubleSide);
      assert.notEqual(ms[1]!.customDepthMaterial, ms[2]!.customDepthMaterial);
      assert.notEqual(
        ms[1]!.customDepthMaterial!.customProgramCacheKey(),
        ms[2]!.customDepthMaterial!.customProgramCacheKey(),
      );
      ms[0]!.material = mk('world_leaf_block', false, 0, 0.3, null);
      bindChunkFloraMeshes(ms[0]!, clk, new Map());
      assert.equal(ms[0]!.customDepthMaterial, undefined);
      const [wRoot, pRoot] = [new THREE.Group(), new THREE.Group()];
      const dm = (
        [
          [0.2, THREE.FrontSide],
          [0.8, THREE.FrontSide],
          [0.2, THREE.BackSide],
        ] as const
      ).map(([s, side]) => new THREE.Mesh(geo, mk('world_leaf_block', false, 0.5, s, side)));
      pRoot.add(...dm);
      deduplicateWorldMaterials(pRoot, wRoot);
      assert.ok(dm[0]!.material !== dm[1]!.material && dm[0]!.material !== dm[2]!.material);
      const mkCut = (alpha: number, all: boolean, off: number, pad: number) => {
        const buf = new Uint8Array(off + 1024).fill(pad);
        const view = buf.subarray(off, off + 1024).fill(255);
        for (let i = 3; i < (all ? 1024 : 4); i += 4) view[i] = alpha;
        const map = new THREE.DataTexture(view, 16, 16);
        const mat = mk('world_leaf_block', false, 0.5, 0.3, THREE.FrontSide);
        mat.map = map;
        const disp = { mat: 0, map: 0 };
        mat.addEventListener('dispose', () => (disp.mat += 1));
        map.addEventListener('dispose', () => (disp.map += 1));
        return { mesh: new THREE.Mesh(geo, mat), mat, map, disp };
      };
      for (const [a, b, all, off] of [
        [255, 0, false, 0],
        [255, 0, true, 0],
        [0, 255, true, 0],
        [255, 0, false, 16],
      ] as const) {
        const wr = new THREE.Group();
        const items = [
          mkCut(a, all, off, 1),
          mkCut(b, all, off, 1),
          mkCut(b, all, off ? off + 16 : 0, 7),
        ];
        for (const it of items) deduplicateWorldMaterials(new THREE.Group().add(it.mesh), wr);
        const [m0, m1, m2] = items.map((it) => it.mesh.material as THREE.MeshStandardMaterial);
        assert.notEqual(m0, m1);
        assert.equal(m2, m1);
        const prevKey = m1!.customProgramCacheKey;
        m1!.customProgramCacheKey = () => `${prevKey.call(m1)}|aerial`;
        const b3 = mkCut(b, all, off ? off + 16 : 0, 9);
        deduplicateWorldMaterials(new THREE.Group().add(b3.mesh), wr);
        assert.equal(b3.mesh.material, m1);
        assert.deepEqual([b3.disp.mat, b3.disp.map], [1, 1]);
        assert.equal(((m0!.map as THREE.DataTexture).image.data as Uint8Array)[3], a);
        assert.equal(((m1!.map as THREE.DataTexture).image.data as Uint8Array)[3], b);
        assert.deepEqual(
          items.map((it) => [it.disp.mat, it.disp.map]),
          [
            [0, 0],
            [0, 0],
            [1, 1],
          ],
        );
        const shared = wr.userData.__ashfoxSharedWorldMats as Map<string, THREE.Material>;
        assert.equal(shared.size, 2);
        for (const m of shared.values()) m.dispose();
        assert.deepEqual([items[0]!.disp.mat, items[1]!.disp.mat], [1, 1]);
        items[0]!.map.dispose();
        items[1]!.map.dispose();
      }
      // #3357: exact linear base/emissive RGB and HDR dedup across attach and reload.
      for (const [kind, slot, x, y] of [
        ['std', 'color', 0.5, 0.5001],
        ['std', 'color', 1, 2],
        ['std', 'emissive', 0.5, 0.5001],
        ['std', 'emissive', 1, 2],
        ['phys', 'color', 1, 2],
        ['phys', 'emissive', 0.5, 0.5001],
        ['basic', 'color', 0, 1],
      ] as const) {
        const pick = (m: THREE.Material) =>
          slot === 'color'
            ? (m as THREE.MeshBasicMaterial).color
            : (m as THREE.MeshStandardMaterial).emissive;
        const mkC = (r: number, tv: number) => {
          const map = new THREE.DataTexture(new Uint8Array([tv, 255, 255, 255]), 1, 1);
          const m = new (
            kind === 'basic'
              ? THREE.MeshBasicMaterial
              : kind === 'phys'
                ? THREE.MeshPhysicalMaterial
                : THREE.MeshStandardMaterial
          )({ name: 'world_color_probe', map });
          pick(m).setRGB(r, 0, 0);
          const d = { m: 0, t: 0 };
          m.addEventListener('dispose', () => (d.m += 1));
          map.addEventListener('dispose', () => (d.t += 1));
          return { mesh: new THREE.Mesh(geo, m), m, map, d };
        };
        for (const [r0, r1] of [
          [x, y],
          [y, x],
        ] as const) {
          const wr = new THREE.Group();
          const all = [mkC(r0, 10), mkC(r1, 10), mkC(r1, 10), mkC(r1, 20)];
          const [c0, c1, dup, alt] = all;
          const gs = all.map((c) => new THREE.Group().add(c.mesh));
          for (const g of [gs[0]!, gs[1]!, gs[3]!]) {
            deduplicateWorldMaterials(g, wr);
            wr.add(g);
          }
          wr.remove(gs[1]!);
          deduplicateWorldMaterials(gs[2]!, wr);
          wr.add(gs[2]!);
          assert.notEqual(c0!.mesh.material, c1!.mesh.material, `${kind}.${slot} ${r0} vs ${r1}`);
          assert.notEqual(c1!.mesh.material, alt!.mesh.material, `${kind}.${slot} distinct map`);
          assert.equal(dup!.mesh.material, c1!.mesh.material, `${kind}.${slot} reload ${r1}`);
          assert.equal(
            all.map((c) => pick(c.mesh.material).r).join(','),
            `${r0},${r1},${r1},${r1}`,
          );
          assert.equal(all.map((c) => `${c.d.m}:${c.d.t}`).join(' '), '0:0 0:0 1:1 0:0');
          for (const c of [c0!, c1!, alt!]) [c.m, c.map].forEach((r) => r.dispose());
        }
      }
      const [pScene, pCam] = [new THREE.Scene(), new THREE.PerspectiveCamera()];
      const pMesh = Object.assign(ms[0]!, { castShadow: true, customDepthMaterial: dLeaf });
      pScene.add(pMesh);
      const idx = createPointCasterIndex();
      let pDirty = 0;
      const bump = () => void (pDirty += 1);
      idx.collect(pScene, pCam, bump);
      idx.collect(pScene, pCam, bump);
      dLeaf.alphaTest = 0.25;
      idx.collect(pScene, pCam, bump);
      assert.equal(pDirty, 2);
      const pts = (z: number) =>
        [-1, 1].flatMap((x) => [-1, 1].map((y) => new THREE.Vector3(x, y, z)));
      const casc = new WorldCascades();
      const csm = {
        camera: pCam,
        lightDirection: new THREE.Vector3(0, -1, 0),
        lightMargin: 10,
        shadowMapSize: 1024,
        lights: [new THREE.DirectionalLight(), new THREE.DirectionalLight()],
        frustums: [0, 1].map(() => ({ vertices: { near: pts(-1), far: pts(1) } })),
        updateFrustums() {},
      };
      pCam.updateMatrixWorld();
      casc.update(csm as never, pCam);
      assert.equal(casc.getDirtyMask(), 3);
      csm.lights[1]!.shadow.needsUpdate = false;
      for (let f = 0; f < 2; f++) {
        casc.update(csm as never, pCam);
        assert.equal(casc.getDirtyMask(), 1);
        assert.equal(csm.lights[1]!.shadow.needsUpdate, false);
      }
      casc.invalidate();
      casc.update(csm as never, pCam);
      assert.equal(casc.getDirtyMask(), 3);
      assert.equal(csm.lights[1]!.shadow.needsUpdate, true);
      releaseFloraDepthMaterials(clk);
      geo.dispose();
      tex.dispose();
    }
  })(),
);
