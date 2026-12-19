import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildStructureBakedMesh,
  buildStructureGlbBytes,
  compileStructureUnits,
  decodePngBytesRgba,
  DEFAULT_ASHFOX_SETTINGS,
  exportStructureGltfResolved,
  parseStructureSource,
  type AshfoxSettings,
  type StructureBakedMesh,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';
import { exportNonWorldDirectoryWorkspace } from '../../src/export/directoryCore';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { publishReadonly } from '../../src/readonlyBuffer';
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
    const jambProduct = compileStructureUnits(
      testStructureCatalog,
      'jamb_cut.ashfox',
      new Map([['jamb_cut.ashfox', parseStructureSource(jambSrc, 'jamb_cut.ashfox')]]),
      {},
      relativePosix,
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
    const bakePilaster = (grid: StructureGrid, cutawayY: number) =>
      buildStructureBakedMesh(
        jambProduct,
        grid,
        pilasterLighting,
        {},
        {
          arch: 'dungeon',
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
          caps.push({
            x0: Math.round(x0 * 1e4) / 1e4,
            x1: Math.round(x1 * 1e4) / 1e4,
            z0: Math.round(z0 * 1e4) / 1e4,
            z1: Math.round(z1 * 1e4) / 1e4,
            u0: Math.round(Math.min(b.uvs[i0 * 2]!, b.uvs[i1 * 2]!, b.uvs[i2 * 2]!) * 1e4) / 1e4,
            u1: Math.round(Math.max(b.uvs[i0 * 2]!, b.uvs[i1 * 2]!, b.uvs[i2 * 2]!) * 1e4) / 1e4,
            v0:
              Math.round(
                Math.min(b.uvs[i0 * 2 + 1]!, b.uvs[i1 * 2 + 1]!, b.uvs[i2 * 2 + 1]!) * 1e4,
              ) / 1e4,
            v1:
              Math.round(
                Math.max(b.uvs[i0 * 2 + 1]!, b.uvs[i1 * 2 + 1]!, b.uvs[i2 * 2 + 1]!) * 1e4,
              ) / 1e4,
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
    const pilasterCut3 = collectPilasterUpCaps(bakePilaster(pilasterGrid, 3), 3);
    const pilasterCut5 = collectPilasterUpCaps(bakePilaster(pilasterGrid, 5), 5);
    const pilasterUncut6 = collectPilasterUpCaps(bakePilaster(pilasterGrid, 6), 5);
    assertPilasterCaps(pilasterCut3, 'pilaster cutaway maxY=3');
    assertPilasterCaps(pilasterCut5, 'pilaster cutaway maxY=5');
    assert.deepEqual(pilasterCut5, pilasterUncut6, 'maxY=5 matches maxY=6 with air row above');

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
  })(),
);
