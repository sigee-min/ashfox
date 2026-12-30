import { cellIndices, readCell } from '../../../engine-core/src/compiler/structure/bricks';
import { StructureInputError } from '../../../engine-core/src/project/structure/contract';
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
  type StructureProduct,
} from '../../../engine-core/src/index';
import { structureArchetype } from '../../../engine-core/src/exports/regional';
import { exportNonWorldDirectoryWorkspace } from '../../../engine-core/src/export/directoryCore';
import { evaluateStructureQuality } from '../../../engine-core/src/audit/structure/evaluate';
import { canonicalTextureBytes } from '../../../engine-core/src/export/bundle';
import type { TextureAsset } from '../../../engine-core/src/model';
import { sha256ByteDigest } from '../../../engine-core/src/provenance/digest';
import {
  applyNodeTransform,
  glbDecoderReady,
  parseGlb,
  readAccessor,
  readAccessorBytes,
  type BufferViewCache,
  type GlbDoc,
} from '../../../engine-core/tests/support/glb';
import { testArtDirection, testSurfaceCatalog } from '../../../engine-core/tests/support/look';
import { testStructureCatalog } from '../../../engine-core/tests/support/look';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { loadStdLibsCached } from '../../../engine-core/tests/support/stdlibs';
import { testStructureSource } from '../../../engine-core/tests/support/structuresource';
import * as THREE from 'three';
import { bindWorldRootPom } from '../../../library/sdk/three/adapters/v185';
import { POM_BOUNDS_ATTRIBUTE } from '../../../library/sdk/spec/surface';
import {
  bindChunkFloraMeshes,
  deduplicateWorldMaterials,
  releaseFloraDepthMaterials,
} from '../../../library/sdk/three/core/worldFlora';
import { binaryFiles, exportProject } from '../../../engine-core/tests/export/fixture';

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
  const boxes = result.hooks.colliders.colliders.filter((b) => b.shape === 'box');
  assert.ok(!boxes.some((b) => b.max[2] > 2 && b.max[1] > 1));
  assert.ok(boxes.some((b) => b.min[0] === -1 && b.max[0] === 1 && b.max[1] === 2.5));
  assert.ok(boxes.some((b) => b.max[1] === 5));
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
      const { doc, binBytes } = parseGlb(glb);
      type Image = ReturnType<typeof readImage>;
      const materials = new Map<string, { base: Image; normal?: Image }>();
      doc.materials?.forEach((mat) => {
        if (!mat.name || mat.pbrMetallicRoughness?.baseColorTexture?.index === undefined) return;
        const base = readImage(doc, binBytes, mat.pbrMetallicRoughness.baseColorTexture.index);
        const i = mat.normalTexture?.index;
        const normal = i === undefined ? undefined : readImage(doc, binBytes, i);
        materials.set(mat.name, { base, normal });
      });
      return materials;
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
    const standardTrees = new Map(
      [...stdLib]
        .filter(
          ([id]) => id.startsWith('std/asset/tree/') || id === 'std/asset/street/urban_street_tree',
        )
        .map(([id, source]) => [id.split('/').pop()!, source]),
    );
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
      for (const [design, { grid: g }] of Object.entries({
        default: prod.structure,
        ...prod.variants,
      })) {
        if (g.auditProfile !== 'tree') continue;
        const [w, , d] = g.size,
          layer = w * d,
          bark = new Set<number>(),
          leaves = new Set<number>(),
          rows = new Set<number>(),
          row = (i: number) => Math.floor(i / layer),
          label = `${entryName}/${design}`;
        for (const i of cellIndices(g.voxels)) {
          const block = g.states[readCell(g.voxels, i)]!.descriptor;
          if (block.bark) bark.add(i);
          if (block.foliage) {
            leaves.add(i);
            rows.add(row(i));
          }
        }
        assert.ok(bark.size, label);
        if (standardTrees.has(entryName)) {
          const beside = (i: number) => [i - 1, i + 1, i - w, i + w],
            low = Math.min(...rows),
            high = Math.max(...rows),
            hangs = /tags = \[.*\bwillow\b/.test(source),
            // Willow curtains hang below the lowest leaves that touch wood.
            inner = [...leaves].filter((i) => !hangs || beside(i).some((j) => bark.has(j))),
            crown = Math.min(...inner.map(row));
          assert.ok(!hangs || crown - low >= 3, label);
          assert.ok(high >= row(Math.max(...bark)) + 2, label);
          assert.equal(rows.size, high - low + 1, label);
          for (const i of bark) {
            if (row(i) < crown) continue;
            assert.ok(i % w > 0 && i % w < w - 1, label);
            for (const j of beside(i))
              assert.ok(row(j) === row(i) && (leaves.has(j) || bark.has(j)), label);
          }
        }
        const seen = new Set([bark.values().next().value!]);
        for (const i of seen)
          for (const step of [1, -1, w, -w, layer, -layer]) {
            const j = i + step,
              span = Math.abs(step) === 1 ? w : layer;
            if (!bark.has(j)) continue;
            if (Math.abs(step) === layer || Math.floor(i / span) === Math.floor(j / span))
              seen.add(j);
          }
        assert.equal(seen.size, bark.size, entryName);
      }
      return buildStructureGlbBytes(prod.structure, { includeLods: true });
    };

    for (const [name, source] of standardTrees) compileFixture(name, source, true);
    const combined = { maxColors: 2 };
    const hallDef = compileFixture('ground_hall', groundStructSrc, true);
    const hallDefCold = compileFixture('ground_hall', groundStructSrc, false);
    assert.equal(Buffer.compare(hallDef, hallDefCold), 0, 'default ground warm vs cold');
    const hallOvr = compileFixture('ground_hall', groundStructSrc, true, undefined, combined);
    const hallOvrCold = compileFixture('ground_hall', groundStructSrc, false, undefined, combined);
    const hallOvrWs = compileFixture('ground_hall', groundStructSrc, true, combined);
    assert.equal(Buffer.compare(hallOvr, hallOvrCold), 0, 'override ground warm vs cold');
    assert.equal(Buffer.compare(hallOvr, hallOvrWs), 0, 'workspace vs override equivalence');
    const treeDef = compileFixture('mini_oak', treeSrc, true);
    const treeOvr = compileFixture('mini_oak', treeSrc, true, undefined, combined);
    const treeDefMats = inspectGlb(treeDef);
    // Whole-cell faces and native cutout coverage in the delivered oak.
    {
      const { doc, bin, binBytes } = parseGlb(treeDef);
      const lNode = doc.nodes.find((n) => n.name?.endsWith('_leaves'))!;
      const prim = doc.meshes[lNode.mesh!]!.primitives[0]!;
      const leaf = doc.materials![prim.material!]!;
      assert.partialDeepStrictEqual(leaf, {
        alphaMode: 'MASK',
        extras: { ashfoxRole: 'leaf_block' },
      });
      const attrs = prim.attributes;
      const lPos = applyNodeTransform(readAccessor(doc, bin, attrs.POSITION!, new Map()), lNode);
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
        turns.add(
          [
            Math.sign(cross),
            ...[0, 1].map((i) => uv[a + i] === Math.min(...corners.map((j) => uv[j * 2 + i]!))),
          ].join(),
        );
        assert.equal(qCenters.has(k), false, `coplanar dup leaf face at ${k}`);
        qCenters.add(k);
      }
      assert.equal(turns.size, 8);
      assert.equal(leaf.normalTexture, undefined);
      const { rgba, width, height } = readImage(
        doc,
        binBytes,
        leaf.pbrMetallicRoughness?.baseColorTexture?.index,
      );
      const gaps = new Map<string, number>();
      for (let i = 0; i < indices.length; i += 6) {
        const corners = indices.slice(i, i + 6);
        const [x, y] = [0, 1].map((axis) =>
          Math.floor(Math.min(...corners.map((k) => uv[2 * k + axis]!)) * (axis ? height : width)),
        ) as [number, number];
        const key = [x, y].join();
        if (gaps.has(key)) continue;
        let open = 0;
        for (let v = y; v < y + 128; v++)
          for (let u = x; u < x + 128; u++) if (rgba[(v * width + u) * 4 + 3]! < 128) open++;
        gaps.set(key, open / (128 * 128));
      }
      const [closed, cutout] = [...gaps.values()].sort((a, b) => a - b);
      assert.equal(gaps.size, 2);
      assert.equal(closed, 0);
      assert.ok(cutout! >= 0.04 && cutout! <= 0.1);
    }
    for (const [key, base, override] of [
      ['mini_oak_atlas_opaque', treeDefMats, inspectGlb(treeOvr)],
      ['ground_hall_atlas_opaque', inspectGlb(hallDef), inspectGlb(hallOvr)],
    ] as const) {
      const a = base.get(key)!,
        b = override.get(key)!;
      assert.equal(isFlatNormal(a.normal!.rgba), false, key);
      assert.deepEqual(b.normal!.rgba, a.normal!.rgba, key);
      if (key === 'ground_hall_atlas_opaque')
        assert.ok(uniqueRgbCount(b.base.rgba) < uniqueRgbCount(a.base.rgba));
    }

    // Canopy hollow (0 vs 95 + determinism repeat).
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
      const f0 =
        readCell(g0.voxels, i) > 0 && g0.states[readCell(g0.voxels, i)]!.descriptor.foliage;
      const f95 =
        readCell(g95a.voxels, i) > 0 && g95a.states[readCell(g95a.voxels, i)]!.descriptor.foliage;
      const d2 =
        ((i % 17) - 8) ** 2 + (Math.floor(i / 289) - 8) ** 2 + ((Math.floor(i / 17) % 17) - 8) ** 2;
      if (d2 < 9) [core0, core95] = [core0 + Number(f0), core95 + Number(f95)];
      else assert.equal(f95, f0, `hollow outer voxel ${i}`);
    }
    assert.ok(core95 < core0, `hollow=95 must open interior (${core95} vs ${core0})`);
    // Same-process alternation in both orders.
    const hallDefAgain = compileFixture('ground_hall', groundStructSrc, true);
    assert.equal(Buffer.compare(hallDefAgain, hallDef), 0, 'default stable after overrides');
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
    const clearGlass = testArtDirection.palette.find((m) => m.id === 'glass_clear')!;
    const texelPack = (size: number) => `ashfox 1 module pack {
  import "./coatings.ashfox" as kit;
  export design p_tex : surface_texture { size = ${size}px; seed = 3; relief = 0.02; ramp = [#7a7d80, #94979a]; layers = [{ kernel = fbm; scale = 4; amount = 0.6; }]; roughness = { base = 0.8; from_height = 0; }; }
  export design p_face : surface { tiles = [p_tile]; finish = kit.satin; relief_pattern = kit.grooves; contact = kit.alloy; texture = p_tex; material = stone; flags = { architecture = true; }; }
  export design p_block : block { palette_key = p_block; form = full; surface = p_face; minecraft = "stone"; }
  ${['lantern', 'lantern', 'torch', ''].map((kind, i) => `export design lamp${i} : block { form = full; surface = p_face; emissive = { ${kind ? `kind = ${kind};` : ''} intensity = 2; color = ${i ? '(0,0,1)' : '(1,0,0)'}; radius = 4m; }; }`).join('\n')}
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
                modules: packed
                  ? ['pack', 'coatings'].map((name) => ({
                      subpath: './' + name,
                      path: name + '.ashfox',
                    }))
                  : [],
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
          ...(packed
            ? [
                { path: 'assets/structures/pack.ashfox', source: texelPack(size) },
                {
                  path: 'assets/structures/coatings.ashfox',
                  source: `ashfox 1 module coatings {
              export design satin : surface_finish { roughness = 0.25; }
              export design grooves : relief_pattern { depth = 0.013m; }
              export design alloy : contact_profile { boundary = solid; }
            }`,
                },
              ]
            : []),
          {
            path: 'assets/structures/t.ashfox',
            source: `ashfox 1 structure t {
  ${uses(furnished ? `${f} ${g} barrel. shapes.` : `${f} ${g}`)}
  ${family === 'motion' ? 'import "std/asset/furniture/pendant" as wick;' : ''}
  size = (7b, 5b, 7b);
  palette { f = ${f}; g = ${g}; ${family === 'pack' ? 'a = pk.lamp0; b = pk.lamp1; c = pk.lamp2; d = pk.lamp3;' : ''} ${furnished ? 'pane = shapes.block_glass_pane;' : ''} }
  ${family === 'pack' ? [0, 1, 2, 3].map((i) => `set { at = (${i}b,0b,3b); block = ${'abcd'[i]}; }`).join(' ') : ''}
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
      if (packed) {
        const { lights } = prod.structure.playableMeta;
        assert.deepEqual(
          lights.map(({ kind, color, intensity, radius }) => [kind, color, intensity, radius]),
          family === 'mixed'
            ? []
            : [
                ['lantern', '#ff0000', 2, 4],
                ['lantern', '#0000ff', 2, 4],
                ['torch', '#0000ff', 2, 4],
                [undefined, '#0000ff', 2, 4],
              ],
        );
      }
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
              if (family === 'pack') assert.equal(layer.reliefDepthM, 0.013);
              const size = [orm.width, orm.height];
              const [x, y, w, h] = rects![i]!.map((v, k) => Math.round(v * size[k % 2]!));
              if (family === 'pack') assert.equal(orm.rgba[(y! * orm.width + x!) * 4 + 1], 64);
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
      material.userData = {
        pomDepthM: 0.02,
        ashfoxTerrainArray: {
          layers: rects.map(() => ({ family: testSurfaceCatalog.surfaces[0]!.family })),
          rects,
        },
      };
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
    const header =
      'block = door; lintel = oak_log; recess = 1; porch { depth = 1; floor = floor; pillars = oak_log; canopy = wall; }';
    for (const [wall, axis, i] of [
      ['north', 'x', 10],
      ['south', 'x', 38],
      ['west', 'z', 22],
      ['east', 'z', 26],
    ] as const) {
      const { grid: g } = jamb(
        jambSrc.replace('hall.north', 'hall.' + wall).replace('block = door;', header),
      );
      const at = (index: number) => g.states[readCell(g.voxels, 3 * 49 + index)]!;
      assert.equal(at(i).axis, axis);
      if (wall === 'north') assert.equal(at(3).block, 'stone_bricks');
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
    const delivered = async (asset: typeof model, role: 'exterior' | 'distant') => {
      const part = asset.fragments.find((f) => f.role === role)!;
      const layers = asset.tiles.map((_, i) => i);
      return parseGlb((await part.encode(layers, false)).bytes);
    };
    const near = await delivered(model, 'exterior');
    const coverage = ({ doc, bin }: typeof near) => {
      const area = new Map<number, number>();
      const frame = doc.nodes.find((n) => n.name === 'fixed' || n.mesh === 0)!;
      for (const { attributes, indices } of doc.meshes[0]!.primitives) {
        const read = (id: number) => readAccessor(doc, bin, id);
        const xyz = applyNodeTransform(read(attributes.POSITION!), frame);
        const colors = read(attributes.COLOR_0!);
        const index = read(indices!);
        const point = (i: number) => new THREE.Vector3().fromArray(xyz, index[i]! * 3);
        for (let i = 0; i < index.length; i += 3) {
          const layer = colors[index[i]! * 4 + 3]!;
          const triangle = new THREE.Triangle(point(i), point(i + 1), point(i + 2));
          area.set(layer, (area.get(layer) ?? 0) + triangle.getArea());
        }
      }
      return area;
    };
    assert.deepEqual(coverage(await delivered(model, 'distant')), coverage(near));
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

    // #3222: stepped building, sub-voxel lantern states and open-frame collision.
    const s = (d: boolean) =>
      `ashfox 1\nstructure stepped_subvoxel { size = (15b, 14b, 12b); palette { stone = stone_bricks; plaster = oak_planks; board = spruce_planks; post = spruce_log(axis = y); glass = glass_pane; rail = oak_fence; stair = oak_stairs; slab = oak_slab(type = bottom); door = oak_door(facing = south, half = lower, hinge = left, open = false); ${d ? 'wall_rail = cobblestone_wall; lamp = lantern(hanging = true); stand = lantern(hanging = false); rod = chain; lad = ladder(facing = north);' : ''} } floor ground { at = 0b; height = 5b; room hall { from = (2b, 2b); size = (11b, 8b); kind = hall; wall = stone; floor = board; ceiling = board; frame = post; } facade hall.south { door { at = center; size = (1b, 2b); block = door; } } facade hall.east { window { at = center; size = (3b, 2b); y_offset = 1b; glass = glass; } } facade hall.west { arch { at = center; size = (3b, 3b); frame = stone; } } } floor upper { at = 5b; height = 4b; jetty_s = 1; room loft { from = (2b, 2b); size = (11b, 8b); kind = hall; wall = plaster; floor = board; ceiling = board; frame = post; } facade loft.south { window { at = center; size = (3b, 2b); y_offset = 1b; glass = glass; } } } roof { on = loft; style = gable; axis = x; overhang = 1b; stair = stair; ridge = slab; under_eave = true; } staircase { in_room = hall; style = straight; at = (5b, 4b); y_from = 0b; y_to = 5b; facing = east; stair = stair; landing = slab; rail = rail; } ${d ? 'set { at = (5b, 2b, 10b); block = stone; } set { at = (9b, 2b, 10b); block = stone; } set { at = (11b, 2b, 10b); block = stone; } set { at = (7b, 4b, 10b); block = lamp; } set { at = (5b, 2b, 11b); block = stand; } set { at = (9b, 2b, 11b); block = rod; } set { at = (11b, 2b, 11b); block = lad; } box { from = (1b, 1b, 10b); to = (3b, 1b, 10b); block = rail; } box { from = (11b, 1b, 10b); to = (13b, 1b, 10b); block = wall_rail; }' : ''} }`;
    const u = (m: string, f = new Map([['s', parseStructureSource(m, 's')]])) =>
      compileStructureUnits(testStructureCatalog, 's', f, {}, relativePosix);
    for (const side of [-1, 1]) {
      const boundary = (m: StructureBakedMesh, offset = 0) =>
        m.batches
          .flatMap(({ positions, normals }) =>
            Array.from(positions).flatMap((z, i) =>
              i % 3 === 2 && z === 0 && normals[i] === side
                ? [[positions[i - 2]! + offset, positions[i - 1]!]]
                : [],
            ),
          )
          .sort();
      const row = (shape: string, cells: string) =>
        u(`ashfox 1 structure run { size = (${cells.length}b,2b,2b);
        palette { step = ${shape}; ${cells.includes('f') ? `f = furnace(facing = ${side > 0 ? 'north' : 'south'}, lit = false);` : ''} }
        box { from = (0b,0b,${side > 0 ? 0 : 1}b); to = (${cells.length - 1}b,0b,${side > 0 ? 0 : 1}b); block = step; }
        ${Array.from(cells, (c, x) => `set { at = (${x}b,0b,${side > 0 ? 1 : 0}b); block = ${c === 'f' ? 'f' : 'stone_bricks'}; }`).join(' ')} }`);
      for (const shape of ['oak_slab(type = bottom)', 'oak_stairs(facing = north)']) {
        const single = row(shape, 'f').bakedMesh;
        assert.equal(boundary(single).length, 4);
        assert.deepEqual(boundary(row(shape, 'c').bakedMesh), []);
        for (const cells of ['cf', 'fc'])
          assert.deepEqual(
            boundary(row(shape, cells).bakedMesh),
            boundary(single, cells.indexOf('f') - 0.5),
          );
        assert.equal(
          row(shape, 'cc').bakedMesh.mergedQuadCount,
          row(shape, 'c'.repeat(16)).bakedMesh.mergedQuadCount,
        );
      }
      for (const tier of Object.values(row('stone_bricks', 'f').lodLevels!))
        assert.equal(boundary(tier).length, 4);
    }
    {
      const shell = u(`ashfox 1 structure flush { size=(7b,6b,7b);
        palette { f=oak_planks; pane=glass_pane; }
        ${cask.replace(/place cask[^}]*}/, 'dna { arch = rustic; }')} }`).grid;
      const room = shell.interiors![0]!,
        opening = shell.openings[0]!,
        glazing = opening.glazing!;
      const flush = (block: string) =>
        u(`ashfox 1 structure run { size=(7b,3b,7b);
        palette { n=furnace(facing=north,lit=false); s=furnace(facing=south,lit=false); }
        set {at=(0b,0b,0b);block=n;} set {at=(0b,0b,1b);block=s;}
        set {at=(3b,1b,2b);block=${block === 'n' ? 's' : block};}
        box {from=(2b,1b,4b);to=(3b,1b,4b);block=${block};}
        set {at=(3b,2b,3b);block=${block};}
        box {from=(3b,0b,3b);to=(4b,0b,3b);block=${block};} }`);
      const air = flush('air');
      const lamp = room.ir.boxes.find((b) => b.layer === 'emissive')!;
      const box = { ...lamp, from_16: [49, 16, 48], to_16: [63, 32, 64] } as const;
      const rotated = {
        ...box,
        id: 'turned',
        from_16: [68, 16, 52],
        to_16: [76, 27, 60],
        rotation_y_deg: 30,
        pivot_16: [72, 16, 56],
      } as const;
      const pane = { ...glazing.boxes[0]!, from_16: [39, 17, 49], to_16: [41, 31, 64] } as const;
      const interiors = [{ ...room, ir: { ...room.ir, boxes: [box, rotated] } }];
      const openings = [{ ...opening, glazing: { ...glazing, boxes: [pane] } }];

      const { lighting, blockSettings } = air;
      const stone = flush('stone_bricks');
      let previous;
      for (const neighbor of [air, stone, flush('n')]) {
        const g = { ...neighbor.grid, interiors, openings };
        const bake = (baseGrid?: typeof g) =>
          buildStructureBakedMesh(air, g, lighting, {}, { blockSettings, baseGrid }).batches;
        const batches = bake(previous);
        if (previous) assert.deepEqual(batches, bake());
        previous = g;
        const faces: string[] = [];
        for (const { role, layer, normals, positions } of batches) {
          if (role !== 'interior' || layer === 'opaque') continue;
          for (let i = 0; i < positions.length; i += 12) {
            const x = Math.round(positions[i]!);
            if (normals[i + 1] === -1 && x >= 0) faces.push(x + ' down');
            if (x === 0 && normals[i + 1] === 1) faces.push('0 up');
            if (normals[i + 2] === 1 || (x === 0 && normals[i + 2] === -1))
              faces.push(x + ' z' + normals[i + 2]);
          }
        }
        assert.deepEqual(
          faces.sort(),
          neighbor === stone ? [] : ['-1 z1', '0 down', '0 up', '0 z-1', '0 z1', '1 down'],
        );
      }
    }
    const mix = (scale: string, seed = 7) =>
      u(`ashfox 1 structure patch { size=(24b,1b,1b); origin_y=-3; seed=${seed};
      palette { m=mix(${scale} stone_bricks * 60%,oak_planks * 40%); }
      box {from=(0b,-2b,0b);to=(23b,-1b,0b);block=m;} }`).grid;
    for (const scale of ['0b', '-1b', '1.5b', '2deg', '2'])
      assert.throws(() => mix(scale + ','), StructureInputError);
    const cells = (g: typeof pair.grid) =>
      Array.from({ length: 48 }, (_, i) => g.states[readCell(g.voxels, i + 24)]!.block);
    assert.deepEqual(cells(mix('')), cells(mix('1b,')));
    const patch = cells(mix('2b,'));
    assert.notDeepEqual(patch, cells(mix('2b,', 8)));
    assert.ok(patch.every((v, i) => v === patch[(i % 24) & ~1]));
    for (const [x, expected] of [
      [-1, '9:6'],
      [0, '1:3 8:6'],
      [4, '1:3 4:6 4:6'],
      [8, '1:3 8:6'],
      [9, '9:3'],
    ] as const) {
      const border =
        x < 0 ? '' : `box {from=(${x % 9}b,4b,0b);to=(${Math.min(x, 8)}b,4b,0b);block=oak_planks;}`;
      const wall = u(
        `ashfox 1 structure wall {size=(9b,5b,1b);box {from=(0b,0b,0b);to=(8b,3b,0b);block=stone_bricks;} ${border}}`,
      );
      const { doc, bin } = await delivered(structureArchetype(wall, {}), 'exterior');
      const a = doc.meshes[0]!.primitives[0]!.attributes;
      const st = readAccessorBytes(doc, bin, a._LIGHT_ST!),
        edge = readAccessorBytes(doc, bin, a._SKY_EDGE!),
        n = readAccessor(doc, bin, a.NORMAL!);
      const runs = [];
      for (let i = 0; i < st.length; i += 4)
        if (st[i + 3] === 4 && n[(i / 4) * 3 + 2]! > 0.9)
          runs.push(`${st[i + 2]}:${((edge[i + 2]! >> 6) | (edge[i + 3]! << 2)) & 7}`);
      assert.deepEqual(
        runs.sort(),
        expected.split(' ').flatMap((v) => Array(4).fill(v)),
      );
    }
    for (const [front, near, far] of [
      ['birch_leaves', 108, 20],
      ['air', 116, 52],
      ['oak_slab', 116, 52],
    ] as const) {
      const crown = structureArchetype(
        u(`ashfox 1 structure crown {size=(3b,3b,3b);
        box {from=(0b,0b,0b); to=(2b,2b,2b); block=oak_leaves;}
        set {at=(1b,1b,1b);block=birch_leaves;} set {at=(1b,1b,0b);block=${front};} }`),
        {},
      );
      for (const [role, count] of [
        ['exterior', near],
        ['distant', far],
      ] as const) {
        const { doc } = await delivered(crown, role);
        const leaf = doc.nodes.find((n) => n.name?.endsWith('_leaves'))!;
        const prim = doc.meshes[leaf.mesh!]!.primitives[0]!;
        assert.equal(doc.accessors![prim.indices!]!.count, 3 * count, front + ' ' + role);
      }
    }
    const tower = (body: string) =>
      u(`ashfox 1 structure tower { size = (300b,250b,300b); origin_y = -16;
      palette { stone = stone_bricks; } ${body} }`);
    const set = 'set { at = (0b,-16b,0b); block = stone; }';
    const line = (ops: string) => `repeat {axis = x; count = 64; ${ops} }`;
    const layer = `repeat {axis = z; count = 64; ${line(set.repeat(5))} }`;
    assert.deepEqual(
      buildStructureGlbBytes(tower(layer)),
      buildStructureGlbBytes(
        tower('box { from = (0b,-16b,0b); to = (63b,-16b,63b); block = stone; }'),
      ),
    );
    assert.throws(() => tower(line(line(layer))), /expanded operations/);
    const tagged = (ops: string, size = '64b,64b,64b') =>
      u(`ashfox 1 structure tagged { import "./stand.ashfox" as stand; import "./post.ashfox" as post;
        size = (${size}); palette { tag = asset(stand, oak_leaves); other = asset(post, oak_leaves); } ${ops} }`);
    const box = 'box { from = (0b,0b,0b); to = (63b,63b,63b); block = tag; }';
    const one = 'set { at = (0b,0b,0b); block = tag; }';
    const air = box.replace('tag', 'air');
    const finish =
      ['1b,0b,0b', '0b,1b,0b', '0b,0b,1b'].map((from) => air.replace('0b,0b,0b', from)).join('') +
      'set { at = (1b,0b,0b); block = stone; }';
    const other = one.replace('tag', 'other');
    const once = tagged(other + box + finish);
    const repeated = tagged(other + box.repeat(43) + finish);
    assert.deepEqual(repeated.grid.customTags, new Map([[0, 's#stand']]));
    assert.deepEqual(repeated.grid.customTags, once.grid.customTags);
    assert.deepEqual(buildStructureGlbBytes(repeated), buildStructureGlbBytes(once));
    // Oversized mesh slices expose the live storage total before any output is built.
    const resident = (ops: string) => {
      try {
        tagged(ops, '3000b,64b,3000b');
        assert.fail('expected mesh admission to fail');
      } catch (error) {
        assert.ok(error instanceof StructureInputError);
        assert.match(error.message, /resident bytes/);
        return error.message;
      }
    };
    const cell = box.replaceAll('63b', '0b');
    const limb = 'limb { from = (0b,0b,0b); to = (0b,3b,0b); radius = 0.5; block = oak_log; }';
    const carve = 'carve { from = (0b,0b,0b); to = (15b,15b,15b); }';
    assert.equal(resident(one), resident(cell));
    assert.equal(resident(other + cell), resident(one));
    assert.notEqual(resident(one), resident(limb));
    assert.equal(resident(cell + limb), resident(limb));
    assert.equal(resident(carve + one + air), resident(air));
    assert.throws(() => tower(air.replaceAll('63b', '239b').repeat(20)), /cell work/);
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
    const [hS, stS] = [ls('true'), ls('false')];
    const [hD, sD] = [hS.descriptor, stS.descriptor];
    assert.ok(hD.hanging && !sD.hanging);
    // The same cage hangs two sixteenths higher. Only its raised handle reaches the ceiling.
    assert.equal(sD.boxes.length, 12);
    assert.equal(Math.min(...sD.boxes.map((box) => box.from[1])), 0);
    assert.equal(Math.max(...sD.boxes.map((box) => box.to[1])), 14);
    assert.deepEqual(
      hD.boxes,
      sD.boxes.map(({ from: [x, y, z], to: [u, v, w], ...box }) => ({
        ...box,
        from: [x, y + 2, z],
        to: [u, v + 2, w],
      })),
    );
    assert.ok(hD.keys.includes('hanging') && sD.keys.includes('hanging'));
    {
      // V3 #3344: cutout depth parity, cache separation, dedup keys, point-caster & CSM dirtyMask.
      const tex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const [geo, clk] = [new THREE.BoxGeometry(), { value: 0 }];
      const mk = (
        ashfoxRole: string,
        sway: boolean,
        alpha: number,
        sss: number,
        shadowSide: THREE.Side | null,
      ) =>
        Object.assign(
          new THREE.MeshStandardMaterial({
            name: 'world_water',
            map: tex,
            alphaTest: alpha,
            shadowSide,
          }),
          {
            userData: {
              ashfoxRole,
              ashfoxFlora: { windSway: sway },
              ashfoxSss: { grid: [1, 1], transmission: [sss] },
            },
          },
        );
      const ms = [
        mk('leaf_block', false, 0.5, 0.3, THREE.DoubleSide),
        mk('scatter_solid', true, 0.5, 0.3, THREE.DoubleSide),
        mk('leaf_block', true, 0.5, 0.3, THREE.DoubleSide),
      ].map((m) => new THREE.Mesh(geo, m));
      for (const m of ms) bindChunkFloraMeshes(m, clk, new Map());
      const dLeaf = ms[0]!.customDepthMaterial!;
      assert.ok(dLeaf && dLeaf.alphaTest === 0.5 && dLeaf.shadowSide === THREE.DoubleSide);
      assert.notEqual(ms[1]!.customDepthMaterial, ms[2]!.customDepthMaterial);
      assert.notEqual(
        ms[1]!.customDepthMaterial!.customProgramCacheKey(),
        ms[2]!.customDepthMaterial!.customProgramCacheKey(),
      );
      ms[0]!.material = mk('leaf_block', false, 0, 0.3, null);
      bindChunkFloraMeshes(ms[0]!, clk, new Map());
      assert.equal(ms[0]!.customDepthMaterial, undefined);
      const [wRoot, pRoot] = [new THREE.Group(), new THREE.Group()];
      const dm = (
        [
          [0.2, THREE.FrontSide],
          [0.8, THREE.FrontSide],
          [0.2, THREE.BackSide],
        ] as const
      ).map(([s, side]) => new THREE.Mesh(geo, mk('leaf_block', false, 0.5, s, side)));
      pRoot.add(...dm);
      deduplicateWorldMaterials(pRoot, wRoot);
      assert.ok(dm[0]!.material !== dm[1]!.material && dm[0]!.material !== dm[2]!.material);
      const mkCut = (alpha: number, all: boolean, off: number, pad: number) => {
        const buf = new Uint8Array(off + 1024).fill(pad);
        const view = buf.subarray(off, off + 1024).fill(255);
        for (let i = 3; i < (all ? 1024 : 4); i += 4) view[i] = alpha;
        const map = new THREE.DataTexture(view, 16, 16);
        const mat = mk('leaf_block', false, 0.5, 0.3, THREE.FrontSide);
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
      releaseFloraDepthMaterials(clk);
      geo.dispose();
      tex.dispose();
    }
  })(),
);
