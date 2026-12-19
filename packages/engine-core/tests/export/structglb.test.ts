import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  decodePngBytesRgba,
  DEFAULT_ASHFOX_SETTINGS,
  exportStructureGltfResolved,
  parseStructureSource,
  type AshfoxSettings,
  type StructureProduct,
} from '../../src/index';
import { exportNonWorldDirectoryWorkspace } from '../../src/export/directoryCore';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { canonicalTextureBytes } from '../../src/export/bundle';
import type { TextureAsset } from '../../src/model';
import { sha256ByteDigest } from '../../src/provenance/digest';
import {
  glbDecoderReady,
  parseGlb,
  readAccessor,
  type BufferViewCache,
  type GlbDoc,
} from '../support/glb';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';
import { testStructureSource } from '../support/structuresource';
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
const glbA = buildStructureGlbBytes(structure, { includeLods: true });
const glbB = buildStructureGlbBytes(structure, { includeLods: true });
assert.equal(Buffer.from(glbA).subarray(0, 4).toString('utf8'), 'glTF');
assert.equal(Buffer.compare(glbA, glbB), 0);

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

    // Conflicting bucket keys and corrupted contentHash fail closed.
    const { document } = exportProject();
    const base = Object.values(document.textures)[0]!;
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
          normal: NonNullable<ReturnType<typeof decodePngBytesRgba>>;
          rects: readonly (readonly [number, number, number, number])[];
          uvs: readonly (readonly [number, number, number, number])[];
        }
      >();
      doc.materials?.forEach((mat, matIdx) => {
        if (!mat.name || mat.pbrMetallicRoughness?.baseColorTexture?.index === undefined) return;
        const base = readImage(doc, binBytes, mat.pbrMetallicRoughness.baseColorTexture.index);
        const normal = readImage(doc, binBytes, mat.normalTexture?.index);
        const extras = mat.extras as
          | {
              ashfoxTerrainArray?: {
                rects?: readonly (readonly [number, number, number, number])[];
              };
            }
          | undefined;
        const rects = extras?.ashfoxTerrainArray?.rects ?? [];
        const uvs: [number, number, number, number][] = [];
        for (const mesh of doc.meshes) {
          for (const prim of mesh.primitives) {
            if (prim.material !== matIdx || prim.attributes.TEXCOORD_0 === undefined) continue;
            const arr = readAccessor(doc, bin, prim.attributes.TEXCOORD_0, bvCache);
            let [uMin, vMin, uMax, vMax] = [Infinity, Infinity, -Infinity, -Infinity];
            for (let i = 0; i < arr.length; i += 2) {
              uMin = Math.min(uMin, arr[i]!);
              uMax = Math.max(uMax, arr[i]!);
              vMin = Math.min(vMin, arr[i + 1]!);
              vMax = Math.max(vMax, arr[i + 1]!);
            }
            uvs.push([uMin, vMin, uMax, vMax]);
          }
        }
        materials.set(mat.name, { base, normal, rects, uvs });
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
  import "std/world/tree/species" as species;
  import "std/structure/tree/palette" as pal;
  size = (9b, 10b, 9b);
  origin_y = -2;
  seed = 131;
  traits { tags = [tree, oak]; }
  palette { bark = species.english_oak.block; leaves = pal.Oak.leaves; }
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
      tilePx: 32,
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
    assert.ok(
      hallAtlasDef.base.width >= 256,
      `expected 128px-grid atlas, got ${hallAtlasDef.base.width}`,
    );

    const hallOvr = compileFixture('ground_hall', groundStructSrc, true, undefined, combined);
    const hallOvrCold = compileFixture('ground_hall', groundStructSrc, false, undefined, combined);
    const hallOvrWs = compileFixture('ground_hall', groundStructSrc, true, combined);
    assert.equal(Buffer.compare(hallOvr, hallOvrCold), 0, 'override ground warm vs cold');
    assert.equal(Buffer.compare(hallOvr, hallOvrWs), 0, 'workspace vs override equivalence');
    const hallOvrMats = inspectGlb(hallOvr);
    const hallAtlasOvr = hallOvrMats.get('ground_hall_atlas_opaque')!;
    assert.ok(
      hallAtlasOvr.base.width < hallAtlasDef.base.width,
      'atlas width must shrink at tilePx=32',
    );
    assert.ok(
      hallAtlasOvr.base.height < hallAtlasDef.base.height,
      'atlas height must shrink at tilePx=32',
    );
    assert.notDeepEqual(
      hallAtlasOvr.rects,
      hallAtlasDef.rects,
      'atlas rects must change with tilePx=32',
    );
    assert.notDeepEqual(hallAtlasOvr.uvs, hallAtlasDef.uvs, 'UVs must shift with tilePx=32');
    assert.equal(
      isFlatNormal(hallAtlasOvr.normal.rgba),
      true,
      'normalStrength=0 must flatten normals',
    );
    assert.equal(isFlatNormal(hallAtlasDef.normal.rgba), false, 'default normals must not be flat');

    const treeDef = compileFixture('mini_oak', treeSrc, true);
    const treeOvr = compileFixture('mini_oak', treeSrc, true, undefined, combined);
    const treeDefMats = inspectGlb(treeDef);
    const treeOvrMats = inspectGlb(treeOvr);
    const crownDef = treeDefMats.get('world_leaf_block')!;
    const crownOvr = treeOvrMats.get('world_leaf_block')!;
    assert.ok(
      crownDef && crownOvr,
      `expected world_leaf_block, got: ${[...treeDefMats.keys()].join(', ')}`,
    );
    assert.equal(crownDef.base.width, crownOvr.base.width * 4, 'crown atlas width 128px -> 32px');
    assert.equal(
      crownDef.base.height,
      crownOvr.base.height * 4,
      'crown atlas height 128px -> 32px',
    );
    assert.notDeepEqual(crownOvr.uvs, crownDef.uvs, 'crown UVs must adjust for tilePx=32');
    const barkDef = treeDefMats.get('struct_atlas_opaque')!;
    const barkOvr = treeOvrMats.get('struct_atlas_opaque')!;
    assert.ok(
      barkDef && barkOvr,
      `expected bark atlas, got: ${[...treeDefMats.keys()].join(', ')}`,
    );
    assert.ok(barkOvr.base.width < barkDef.base.width, 'bark atlas width must shrink at tilePx=32');
    assert.ok(
      barkOvr.base.height < barkDef.base.height,
      'bark atlas height must shrink at tilePx=32',
    );
    assert.equal(
      isFlatNormal(barkOvr.normal.rgba),
      true,
      'tree bark normals flat at normalStrength=0',
    );
    assert.equal(isFlatNormal(barkDef.normal.rgba), false, 'default tree bark normals not flat');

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
        name: 'tilePx',
        patch: { tilePx: 32 },
        check: (b, n) => {
          assert.ok(
            n.get('ground_hall_atlas_opaque')!.base.width <
              b.get('ground_hall_atlas_opaque')!.base.width,
          );
          assert.notDeepEqual(
            n.get('ground_hall_atlas_opaque')!.rects,
            b.get('ground_hall_atlas_opaque')!.rects,
          );
        },
      },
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
          assert.equal(isFlatNormal(n.get('ground_hall_atlas_opaque')!.normal.rgba), true);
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

    // Same-process alternation in both orders, including equal tilePx with different normalStrength.
    const hallDefAgain = compileFixture('ground_hall', groundStructSrc, true);
    assert.equal(Buffer.compare(hallDefAgain, hallDef), 0, 'default stable after overrides');
    const n0a = compileFixture('ground_hall', groundStructSrc, true, undefined, {
      tilePx: 32,
      normalStrength: 0,
    });
    const n15 = compileFixture('ground_hall', groundStructSrc, true, undefined, {
      tilePx: 32,
      normalStrength: 1.5,
    });
    const n0b = compileFixture('ground_hall', groundStructSrc, true, undefined, {
      tilePx: 32,
      normalStrength: 0,
    });
    assert.equal(Buffer.compare(n0a, n0b), 0, 'equal tilePx override repeat stability');
    assert.notEqual(
      Buffer.compare(
        inspectGlb(n0a).get('ground_hall_atlas_opaque')!.normal.rgba,
        inspectGlb(n15).get('ground_hall_atlas_opaque')!.normal.rgba,
      ),
      0,
      'equal tilePx with different normalStrength must differ',
    );
    assert.equal(DEFAULT_ASHFOX_SETTINGS.blocks.tilePx, 128);
  })(),
);
