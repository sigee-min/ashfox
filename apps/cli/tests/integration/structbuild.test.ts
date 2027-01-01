import {
  checkOutput,
  exportSpec,
  pkgSpec,
  writeWorkspace,
  commandOutput,
  REPO_ROOT,
  runJson,
  withTempDir,
} from './support/observecheck';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { BuildFailure } from '@ashfox/asset-build';
import {
  buildStructureBakedMesh,
  buildStructureGlbBytes,
  collectStructureCutBands,
  decodePngBytesRgba,
  type AshfoxSettings,
} from '@ashfox/engine-core';
import { reviveTransportBytes } from '@ashfox/internal-contracts';
import { needsStructureClipPlane } from '../../../../packages/render-core/src/glbStruct';
import type { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';
import {
  glbDecoderReady,
  parseGlb,
  readAccessor,
  type BufferViewCache,
} from '../../../../packages/engine-core/tests/support/glb';
import { inlineBoxSource } from './support/studiocapture';
import { readStructureNbt } from './support/structurenbt';
import {
  assertSlicesPartitionShowcase,
  showcaseCheckSlices,
  materializeShowcaseSlice,
  showcasePackageEntries,
} from './support/showcaseslice';

const assertPackStructures = (zipPath: string, expected: number): void => {
  const packZip = unzipSync(fs.readFileSync(zipPath));
  const manifest = JSON.parse(String(Buffer.from(packZip['manifest.json']!)));
  assert.equal(
    manifest.assets.filter((a: { kind: string }) => a.kind === 'structure').length,
    expected,
  );
  for (const entry of manifest.assets.filter((a: { kind: string }) => a.kind === 'structure')) {
    assert.equal(entry.kind, 'structure');
    assert.ok(packZip[entry.model], entry.model);
    assert.ok(packZip[entry.meta], entry.meta);
  }
};

const buildStructures = async (wsDir: string, seeds: readonly string[]): Promise<void> => {
  // Build only what this case asserts: the structure exports and the structure assets of the
  // coastal_gallery pack. The whole-showcase build belongs to the products oracle and the
  // showcase check to structure.test.ts and its split units.
  const cfgPath = materializeShowcaseSlice(wsDir, seeds);
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { name: string; entry: { packageName: string }; format: string; directory: string }[];
    packs: { name: string; assets: { id: string }[] }[];
  };
  cfg.packs = cfg.packs
    .filter((p) => p.name === 'coastal_gallery')
    .map((p) => ({ ...p, assets: p.assets.filter((a) => a.id.startsWith('structures.')) }));
  cfg.exports = cfg.exports.filter((e) => e.entry.packageName === 'structures');
  // Exercise the alternative NBT output only in the temporary slice.
  const structures = [...cfg.exports];
  cfg.exports.push(
    ...structures.map((e) => ({
      ...e,
      name: e.name + '_nbt',
      directory: e.directory + '_nbt',
      format: 'java_structure',
    })),
  );
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
  const built = (await runJson('build', cfgPath, '--json')).result;
  const checkBundle = await commandOutput(['check', path.join(wsDir, 'dist/build')], {
    timeout: 300000,
  });
  assert.equal(checkBundle.status, 0, checkBundle.stdout + checkBundle.stderr);

  const catalog = JSON.parse(fs.readFileSync(built.catalogPath, 'utf8'));
  // Seeds may import other structures, which the slice keeps as entries too.
  assert.ok(
    catalog.assets.filter((a: { kind: string }) => a.kind === 'structure').length >= seeds.length,
  );

  const packAssets = cfg.packs.flatMap((p) => p.assets).length;
  assert.equal(packAssets, seeds.length);
  const packExp = built.exports.find((e: { id: string }) => e.id === 'coastal_gallery');
  assert.ok(packExp);
  assertPackStructures(path.join(packExp.directory, 'coastal_gallery.zip'), packAssets);
  for (const { name } of structures) {
    const nbtExp = built.exports.find((e: { id: string }) => e.id === name + '_nbt');
    const glbExp = built.exports.find((e: { id: string }) => e.id === name);
    assert.ok(nbtExp && glbExp);
    assertStructureOutputs(nbtExp, glbExp);
  }
};

interface Output {
  id: string;
  directory: string;
}
const assertStructureOutputs = (nbtExp: Output, glbExp: Output): void => {
  const decoded = readStructureNbt(
    fs.readFileSync(path.join(nbtExp.directory, `${nbtExp.id}.nbt`)),
  );
  assert.equal(decoded.dataVersion, 3955);
  assert.ok(decoded.size.every((n) => n > 0));
  assert.ok(decoded.palette.some((entry) => entry.Name === 'minecraft:jigsaw'));
  assert.ok(decoded.palette.some((entry) => entry.Name === 'minecraft:lantern'));

  const glb = fs.readFileSync(path.join(glbExp.directory, `${glbExp.id}.glb`));
  assert.equal(glb.subarray(0, 4).toString('utf8'), 'glTF');
  if (glbExp.id === 'carousel_pavilion') {
    const crown = decoded.blocks
      .filter(({ pos: [x, y, z] }) => x === 7 && z === 7 && y > 5)
      .sort((a, b) => a.pos[1] - b.pos[1])
      .map(({ pos, state }) => [pos[1], decoded.palette[state]!.Properties?.type]);
    assert.deepEqual(crown, [
      [16, 'top'],
      [17, 'bottom'],
    ]);
    const shell = parseGlb(glb).doc.nodes.find((n) => n.extras?.ashfoxRole === 'structure_shell');
    assert.ok(shell?.translation && shell.scale);
    assert.equal(shell.translation[1]! + shell.scale[1]!, 17.5);
  }

  const playableMeta = JSON.parse(
    fs.readFileSync(path.join(glbExp.directory, `${glbExp.id}.structure.json`), 'utf8'),
  );
  const hooks = JSON.parse(
    fs.readFileSync(path.join(glbExp.directory, `${glbExp.id}.hooks.json`), 'utf8'),
  );
  assert.ok(hooks.colliders.colliders.length > 0);
  assert.ok(Array.isArray(playableMeta.zones));
  assert.deepEqual(
    playableMeta.zones.map((zone: { id: string }) => zone.id),
    glbExp.id === 'cliff_archive' ? ['gallery', 'scriptorium'] : ['gallery'],
  );
  assert.ok(Array.isArray(playableMeta.lights) && playableMeta.lights.length > 0);
};

const testStandaloneStructureChecks = async (temp: string): Promise<void> => {
  const wsConfig = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'docs/showcase/.ashfoxworkspace'), 'utf8'),
  ) as { packages: { name: string; manifest: { entries: unknown[] } }[] };
  const expectedStructures =
    wsConfig.packages.find((pkg) => pkg.name === 'structures')?.manifest.entries.length ?? 0;
  assert.ok(expectedStructures > 0);
  const slices = showcaseCheckSlices();
  assertSlicesPartitionShowcase(slices);
  const slice = slices.find((s) => s.id === 'structures');
  assert.ok(slice && slice.seeds.length === expectedStructures);

  const standaloneDir = path.join(temp, 'standalone_check');
  fs.unlinkSync(materializeShowcaseSlice(standaloneDir, slice.seeds));
  const structureDir = path.join(standaloneDir, 'assets/structures');
  const files = fs.readdirSync(structureDir).filter((file) => file.endsWith('.ashfox'));
  assert.equal(files.length, expectedStructures);
  const quay = {
    'module/quay/quay.ashfox': fs.readFileSync(
      path.join(standaloneDir, 'assets/module/quay/quay.ashfox'),
      'utf8',
    ),
  };
  const check = async (file: string, files: Record<string, string> = quay) =>
    JSON.parse(
      String(
        await checkOutput(
          ['--input-json'],
          JSON.stringify({
            name: 'structures/' + path.basename(file),
            source: fs.readFileSync(file, 'utf8'),
            files,
            libraries: [{ name: 'std' }],
          }),
        ),
      ),
    );
  for (const file of files) {
    const source = fs.readFileSync(path.join(structureDir, file), 'utf8');
    const dims = /size = \((\d+)b, (\d+)b, (\d+)b\)/u.exec(source);
    assert.ok(dims);
    const json = await check(path.join(structureDir, file));
    assert.equal(json.ok, true);
    assert.equal(json.result.audit.passed, true);
    assert.ok(json.result.audit.score >= 85);
    assert.deepEqual(json.result.structure.size, dims.slice(1).map(Number));
    assert.equal(json.result.structure.density, 2);
    assert.ok(json.result.structure.playableMeta.lightCount > 0);
    assert.equal(
      json.result.structure.playableMeta.zoneCount,
      file === 'cliff_archive.ashfox' ? 2 : 1,
    );
  }
  const file = path.join(structureDir, files[0]!);
  fs.writeFileSync(path.join(structureDir, 'marker.ashfox'), inlineBoxSource);
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, 'utf8')
      .replace('  seed =', '  import "./marker.ashfox" as marker;\n  seed =')
      .replace('  palette {', '  palette { plaque = asset(marker, stone);')
      .replace(
        '  anchor entrance',
        '  set { at = (0b, 0b, 0b); block = plaque; }\n  anchor entrance',
      ),
  );
  const custom = await check(file, { ...quay, 'structures/marker.ashfox': inlineBoxSource });
  assert.ok(custom.result.structure.customAssets.length >= 1);
  fs.writeFileSync(
    file,
    `ashfox 1 structure deck {
    import "std/structure/block/solids" as s; import "std/structure/block/shapes" as f;
    enclosure = open; size = (6b,4b,3b);
    palette { wood = s.block_oak_planks; step = f.block_oak_stairs(facing = east); }
    box { from = (0b,0b,0b); to = (2b,0b,2b); block = wood; }
    box { from = (2b,1b,0b); to = (2b,1b,2b); block = step; }
    box { from = (3b,1b,0b); to = (5b,1b,2b); block = wood; } }`,
  );
  const { audit } = (await check(file, {})).result;
  assert.equal(audit.passed, true);
  assert.equal(audit.metrics.walkableCells, 18);

  const arcade = `ashfox 1 structure arcade {
    import "std/structure/block/solids" as s; import "std/structure/block/fixtures" as t; import "std/structure/block/shapes" as f;
    enclosure = open; size = (9b,8b,3b);
    palette { stand = t.block_lectern; wood = s.block_oak_planks; rock = s.block_stone; step = f.block_oak_stairs(facing = east); }
    floor grade { at = 0b; height = 3b; room base { kind = courtyard; from = (0b,0b); size = (3b,3b); floor = wood; } }
    floor upper { at = 1b; height = 3b; room deck { kind = courtyard; from = (3b,0b); size = (6b,3b); floor = wood; } }
    box { from = (3b,0b,0b); to = (8b,0b,2b); block = rock; }
    staircase { style = straight; at = (3b,1b); y_from = 0b; y_to = 1b; facing = east; stair = step; }
    anchor entry : std.entry { at = (0b,1b,1b); normal = west; }
    set { at = (0b,1b,0b); block = rock; }
    box { from = (4b,2b,0b); to = (8b,2b,0b); block = wood; }
    box { from = (8b,3b,0b); to = (8b,5b,0b); block = wood; }
    box { from = (4b,5b,0b); to = (8b,5b,2b); block = wood; }
    box { from = (0b,1b,2b); to = (2b,1b,2b); block = stand; }
    box { from = (3b,2b,2b); to = (8b,2b,2b); block = stand; }
  }`;
  const gap = 'carve { from = (6b,1b,1b); to = (6b,1b,1b); }';
  const stairs = /staircase .+|import "std\/structure\/block\/shapes".+|step = f.+?;/g;
  for (const [source, failure] of [
    [arcade, undefined],
    [arcade.replace(stairs, ''), 'playable_circulation'],
    [arcade.replace('(0b,1b,0b)', '(0b,1b,1b)'), 'open_access'],
    [arcade.replace('anchor entry', gap + ' anchor entry'), 'playable_circulation'],
  ] as const) {
    fs.writeFileSync(file, source);
    const { audit } = (await check(file, {})).result;
    assert.equal(audit.passed, !failure);
    assert.equal(audit.hardGates.find((g: { passed: boolean }) => !g.passed)?.id, failure);
    if (!failure) assert.equal(audit.metrics.walkableCells, 12);
  }
  const cfg = writeWorkspace(path.join(temp, 'arcade'), {
    name: 'arcade',
    packages: [pkgSpec({ name: 'structures', root: 'assets/structures', entries: ['arcade'] })],
    files: { 'assets/structures/arcade.ashfox': arcade },
    exports: [exportSpec('arcade', 'structures', 'arcade', 'glb', 'dist/arcade')],
  });
  const built = (await runJson('build', cfg, '--json')).result;
  const out = built.exports[0].directory;
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'arcade.structure.json'), 'utf8'));
  const hooks = JSON.parse(fs.readFileSync(path.join(out, 'arcade.hooks.json'), 'utf8'));
  assert.equal(meta.navigation.walkableCellCount, 12);
  assert.deepEqual(meta.navigation.floorLevels, [0, 1]);
  for (const point of [
    [-4, 1.5, -1],
    [0, 2.5, -1],
    [2, 5.5, 0],
  ])
    assert.ok(
      hooks.colliders.colliders.some((c: { min: number[]; max: number[] }) =>
        point.every((n, i) => c.min[i]! < n && n < c.max[i]!),
      ),
    );
};

const testRejectsInvalidInteriorTargets = async (temp: string, seed: string): Promise<void> => {
  const entryName = seed.split('/')[1]!;
  const cases: readonly (readonly [string, string, readonly string[]])[] = [
    [
      'drapery curtains { on = window; }',
      'window',
      ['windows', 'doors', 'ceiling_span', 'wall', 'shelf'],
    ],
    [
      'partition screen { style = sliding_shoji; on = diagonal; axis = x; at = 5; }',
      'diagonal',
      ['north', 'south', 'east', 'west'],
    ],
  ];
  for (const [idx, [stmt, offending, choices]] of cases.entries()) {
    const wsDir = path.join(temp, `invalid_interior_${idx}`);
    const cfgPath = materializeShowcaseSlice(wsDir, [seed]);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      exports: { name: string; entry: { packageName: string }; directory: string }[];
      packs: unknown[];
    };
    cfg.packs = [];
    cfg.exports = cfg.exports.filter((e) => e.entry.packageName === 'structures');
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const structFile = path.join(wsDir, 'assets/structures', `${entryName}.ashfox`);
    const source = fs.readFileSync(structFile, 'utf8');
    const updated = source.replace(/^( +interior \{)$/m, `$1\n        ${stmt}`);
    assert.notEqual(updated, source, `expected interior block in ${entryName}.ashfox`);
    fs.writeFileSync(structFile, updated);
    const res = await commandOutput(['build', cfgPath, '--json'], { timeout: 120000 });
    assert.notEqual(res.status, 0, `expected build failure for ${stmt}`);
    const payload = JSON.parse(res.stdout) as {
      ok: boolean;
      result: unknown;
      diagnostics: { code: string; message: string; file?: string }[];
    };
    assert.equal(payload.ok, false);
    assert.equal(payload.result, null);
    const diag = payload.diagnostics[0];
    assert.ok(diag, `expected diagnostic for ${stmt}: ${res.stdout}`);
    assert.equal(diag.code, 'structure.syntax');
    assert.ok(
      diag.message.includes(offending),
      `expected ${offending} in CLI error: ${diag.message}`,
    );
    for (const choice of choices) {
      assert.ok(diag.message.includes(choice), `expected ${choice} in CLI error: ${diag.message}`);
    }
    for (const exp of cfg.exports) {
      const dir = path.join(wsDir, exp.directory);
      const exported = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((name) => name !== 'owner.json')
        : [];
      assert.deepEqual(exported, [], `unexpected exported files in ${exp.directory}`);
    }
  }
};

const readGlbMaterials = (glb: Uint8Array) => {
  const { doc, bin, binBytes } = parseGlb(glb);
  const bvCache: BufferViewCache = new Map();
  const materials = new Map<
    string,
    {
      base: NonNullable<ReturnType<typeof decodePngBytesRgba>>;
      normal?: NonNullable<ReturnType<typeof decodePngBytesRgba>>;
      rects: readonly (readonly [number, number, number, number])[];
      uvs: readonly (readonly [number, number, number, number])[];
    }
  >();
  const readPng = (texIdx: number | undefined) => {
    assert.ok(texIdx !== undefined, 'missing texture index');
    const sourceIdx = doc.textures?.[texIdx]?.source;
    assert.ok(sourceIdx !== undefined, 'missing image source index');
    const bvIdx = doc.images?.[sourceIdx]?.bufferView;
    assert.ok(bvIdx !== undefined, 'missing image bufferView');
    const bv = doc.bufferViews[bvIdx]!;
    const decoded = decodePngBytesRgba(
      binBytes.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength),
    );
    assert.ok(decoded, 'failed to decode embedded GLB PNG');
    return decoded;
  };
  doc.materials?.forEach((mat, matIdx) => {
    if (!mat.name || mat.pbrMetallicRoughness?.baseColorTexture?.index === undefined) return;
    const base = readPng(mat.pbrMetallicRoughness.baseColorTexture.index);
    const normal =
      mat.normalTexture?.index !== undefined ? readPng(mat.normalTexture.index) : undefined;
    const extras = mat.extras as
      | { ashfoxTerrainArray?: { rects?: readonly (readonly [number, number, number, number])[] } }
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

const isFlatNormal = (rgba: Uint8Array, skipZeroGutter = false): boolean => {
  let seen = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    if (skipZeroGutter && rgba[i] === 0 && rgba[i + 1] === 0 && rgba[i + 2] === 0) continue;
    seen += 1;
    if (rgba[i] !== 128 || rgba[i + 1] !== 128 || rgba[i + 2] !== 255) return false;
  }
  return seen > 0;
};

const sha256 = (bytes: Uint8Array): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

const testStructureBlockSettingsCli = async (temp: string): Promise<void> => {
  await glbDecoderReady;
  const wsDir = path.join(temp, 'block_settings');
  const cfgPath = materializeShowcaseSlice(wsDir, ['structures/hillside_greenhouse']);
  fs.copyFileSync(
    path.join(REPO_ROOT, 'packages/library/std/asset/tree/orchard_tree.ashfox'),
    path.join(wsDir, 'assets/structures/orchard_tree.ashfox'),
  );
  const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    packages: { name: string; manifest: { entries: { name: string; path: string }[] } }[];
    exports: {
      name: string;
      entry: { packageName: string; entryName: string };
      format: string;
      directory: string;
    }[];
    packs: unknown[];
    settings?: { blocks?: Partial<AshfoxSettings['blocks']> };
  };
  const structPkg = rawCfg.packages.find((p) => p.name === 'structures')!;
  structPkg.manifest.entries.push({ name: 'orchard_tree', path: 'orchard_tree.ashfox' });
  rawCfg.packs = [];
  rawCfg.exports = [
    {
      name: 'hillside_greenhouse',
      entry: { packageName: 'structures', entryName: 'hillside_greenhouse' },
      format: 'glb',
      directory: 'dist/hillside_greenhouse',
    },
    {
      name: 'orchard_tree',
      entry: { packageName: 'structures', entryName: 'orchard_tree' },
      format: 'glb',
      directory: 'dist/orchard_tree',
    },
  ];
  const writeCfg = (blocks?: Partial<AshfoxSettings['blocks']>) => {
    const next = { ...rawCfg };
    if (blocks) next.settings = { blocks };
    else delete next.settings;
    fs.writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`);
  };
  const runBuild = async (extraArgs: string[]) => {
    const built = (await runJson('build', cfgPath, '--json', ...extraArgs)).result;
    const readGlb = (id: string) => {
      const exp = built.exports.find((e: { id: string }) => e.id === id);
      assert.ok(exp, `missing export ${id}`);
      return new Uint8Array(fs.readFileSync(path.join(exp.directory, `${id}.glb`)));
    };
    return {
      house: readGlb('hillside_greenhouse'),
      tree: readGlb('orchard_tree'),
    };
  };
  const cliArgs = ['--set', 'blocks.maxColors=2'];
  const overrideBlocks: Partial<AshfoxSettings['blocks']> = {
    maxColors: 2,
  };

  writeCfg();
  const defCold = await runBuild(['--no-cache']);
  const defWarm = await runBuild([]);
  assert.equal(sha256(defCold.house), sha256(defWarm.house), 'default house cold vs warm');
  assert.equal(sha256(defCold.tree), sha256(defWarm.tree), 'default tree cold vs warm');

  const ovrCliCold = await runBuild(['--no-cache', ...cliArgs]);
  const ovrCliWarm = await runBuild(cliArgs);
  assert.equal(sha256(ovrCliCold.house), sha256(ovrCliWarm.house), 'override house cold vs warm');
  assert.equal(sha256(ovrCliCold.tree), sha256(ovrCliWarm.tree), 'override tree cold vs warm');

  writeCfg(overrideBlocks);
  const ovrWs = await runBuild([]);
  writeCfg();
  assert.equal(sha256(ovrWs.house), sha256(ovrCliWarm.house), 'house workspace vs CLI --set');
  assert.equal(sha256(ovrWs.tree), sha256(ovrCliWarm.tree), 'tree workspace vs CLI --set');

  const houseDefMats = readGlbMaterials(defWarm.house);
  const houseOvrMats = readGlbMaterials(ovrCliWarm.house);
  const houseDefAtlas = houseDefMats.get('hillside_greenhouse_atlas_opaque')!;
  const houseOvrAtlas = houseOvrMats.get('hillside_greenhouse_atlas_opaque')!;
  assert.ok(houseDefAtlas && houseOvrAtlas, 'expected greenhouse packed atlas');
  assert.notEqual(
    Buffer.compare(houseOvrAtlas.base.rgba, houseDefAtlas.base.rgba),
    0,
    'house atlas baseColor pixels must change',
  );
  assert.deepEqual(houseOvrAtlas.normal!.rgba, houseDefAtlas.normal!.rgba);
  assert.equal(
    isFlatNormal(houseDefAtlas.normal!.rgba, true),
    false,
    'house default normals not flat',
  );
  assert.deepEqual(
    houseOvrMats.get('hillside_greenhouse_lod1_atlas_opaque')!.normal!.rgba,
    houseDefMats.get('hillside_greenhouse_lod1_atlas_opaque')!.normal!.rgba,
  );

  const treeDefMats = readGlbMaterials(defWarm.tree);
  const treeOvrMats = readGlbMaterials(ovrCliWarm.tree);
  const barkDef = treeDefMats.get('orchard_tree_atlas_opaque')!;
  const barkOvr = treeOvrMats.get('orchard_tree_atlas_opaque')!;
  assert.ok(
    barkDef && barkOvr,
    `expected orchard_tree bark atlas, got: ${[...treeDefMats.keys()].join(', ')}`,
  );
  assert.deepEqual(barkOvr.normal!.rgba, barkDef.normal!.rgba);
  assert.equal(isFlatNormal(barkDef.normal!.rgba), false, 'tree default bark normals not flat');
};

const captureStructurePayload = async (
  houseFile: string,
  viewName: string,
  blocks?: Partial<AshfoxSettings['blocks']>,
) => {
  const prepared = prepare(sealObservation({ file: houseFile }), {
    previewViews: [viewName],
    ...(blocks ? { settings: { blocks } } : {}),
  });
  assert.equal(prepared.product?.kind, 'structure');
  let captured: {
    structure: {
      glb: unknown;
      bakedCutawayY?: number;
      cutSlices?: { label: string; cutY: number; glb: unknown; bakedCutawayY?: number }[];
    };
  } | null = null;
  const renderer = {
    start: async () => undefined,
    evaluate: async (expr: string) => {
      if (expr.startsWith('AshfoxObserver.load(JSON.parse(')) {
        const inner = expr.slice('AshfoxObserver.load(JSON.parse('.length, -2);
        captured = JSON.parse(JSON.parse(inner) as string);
      }
      return { mime: 'image/png', data: '' };
    },
  } as unknown as ChromeRenderer;
  await renderMedia(prepared, viewName, renderer, new AbortController().signal);
  assert.ok(captured, `missing load payload for view ${viewName}`);
  return {
    structure: prepared.product.structure,
    payload: (
      captured as {
        structure: {
          glb: unknown;
          bakedCutawayY?: number;
          cutSlices?: { label: string; cutY: number; glb: unknown; bakedCutawayY?: number }[];
        };
      }
    ).structure,
  };
};

const testStructureCutawayObservation = async (
  wsDir: string,
  overrideBlocks: Partial<AshfoxSettings['blocks']>,
): Promise<void> => {
  const houseFile = path.join(wsDir, 'assets/structures/hillside_greenhouse.ashfox');
  const src = fs.readFileSync(houseFile, 'utf8');
  fs.writeFileSync(
    houseFile,
    src.replace(
      '  preview cutaway { sheet = cutaway; }',
      '  preview cutaway { sheet = cutaway; }\n  preview slice { cutaway = 4; }',
    ),
  );
  const altBlocks: Partial<AshfoxSettings['blocks']> = {
    maxColors: 4,
  };
  const directCut = (
    s: Awaited<ReturnType<typeof captureStructurePayload>>['structure'],
    cutawayY: number,
  ) =>
    buildStructureGlbBytes(
      {
        ...s,
        bakedMesh: buildStructureBakedMesh(s, s.grid, s.lighting, s.customModels, {
          cutawayY,
          blockSettings: s.blockSettings,
        }),
      },
      { includeLods: false },
    );
  const assertViewParity = async (
    label: string,
    blocks: Partial<AshfoxSettings['blocks']> | undefined,
    expectedFlatNormal: boolean,
  ) => {
    const full = await captureStructurePayload(houseFile, 'default', blocks);
    assert.equal(full.payload.bakedCutawayY, undefined, `${label} full view is raw`);
    const fullGlb = reviveTransportBytes(full.payload.glb);
    assert.equal(
      sha256(fullGlb),
      sha256(buildStructureGlbBytes(full.structure, { includeLods: false })),
      `${label} full view unchanged`,
    );
    const slice = await captureStructurePayload(houseFile, 'slice', blocks);
    assert.equal(slice.payload.bakedCutawayY, 4, `${label} slice records baked cutaway height`);
    const sliceGlb = reviveTransportBytes(slice.payload.glb);
    const expectedSlice = directCut(slice.structure, 4);
    assert.equal(sha256(sliceGlb), sha256(expectedSlice), `${label} explicit slice matches bake`);
    const sliceAtlas = readGlbMaterials(sliceGlb).get('hillside_greenhouse_atlas_opaque')!;
    const expectedAtlas = readGlbMaterials(expectedSlice).get('hillside_greenhouse_atlas_opaque')!;
    assert.ok(sliceAtlas && expectedAtlas, `${label} slice atlas present`);
    assert.deepEqual(
      [sliceAtlas.base.width, sliceAtlas.base.height],
      [expectedAtlas.base.width, expectedAtlas.base.height],
      `${label} slice atlas dimensions match bake`,
    );
    assert.equal(
      isFlatNormal(sliceAtlas.normal!.rgba, true),
      expectedFlatNormal,
      `${label} slice normal map`,
    );
    const sheet = await captureStructurePayload(houseFile, 'cutaway', blocks);
    const bands = collectStructureCutBands(
      sheet.structure.grid.floors,
      sheet.structure.grid.size[1],
    );
    assert.ok(sheet.payload.cutSlices && sheet.payload.cutSlices.length === bands.length);
    assert.ok(bands.length > 0, `${label} generated cutaway bands`);
    for (let i = 0; i < bands.length; i += 1) {
      assert.equal(
        sheet.payload.cutSlices[i]!.bakedCutawayY,
        bands[i]!.cutY,
        `${label} cutaway band ${bands[i]!.label} records baked height`,
      );
      const bandGlb = reviveTransportBytes(sheet.payload.cutSlices[i]!.glb);
      const expectedBand = directCut(sheet.structure, bands[i]!.cutY);
      assert.equal(
        sha256(bandGlb),
        sha256(expectedBand),
        `${label} cutaway band ${bands[i]!.label} matches bake`,
      );
      const bandAtlas = readGlbMaterials(bandGlb).get('hillside_greenhouse_atlas_opaque')!;
      const expectedBandAtlas = readGlbMaterials(expectedBand).get(
        'hillside_greenhouse_atlas_opaque',
      )!;
      assert.ok(bandAtlas && expectedBandAtlas, `${label} band ${bands[i]!.label} atlas present`);
      assert.deepEqual(
        [bandAtlas.base.width, bandAtlas.base.height],
        [expectedBandAtlas.base.width, expectedBandAtlas.base.height],
        `${label} cutaway band ${bands[i]!.label} atlas dimensions match bake`,
      );
      assert.equal(
        isFlatNormal(bandAtlas.normal!.rgba, true),
        expectedFlatNormal,
        `${label} cutaway band ${bands[i]!.label} normal map`,
      );
    }
  };

  await assertViewParity('default', undefined, false);
  await assertViewParity('override', overrideBlocks, false);
  await assertViewParity('alt', altBlocks, false);
  const sampleGlb = new Uint8Array([1, 2, 3]);
  assert.equal(needsStructureClipPlane({}), false);
  assert.equal(needsStructureClipPlane({ glb: sampleGlb }), false);
  assert.equal(needsStructureClipPlane({ clipY: 4 }), true);
  assert.equal(needsStructureClipPlane({ clipY: 4, glb: sampleGlb }), true);
  assert.equal(needsStructureClipPlane({ clipY: 4, glb: sampleGlb, bakedCutawayY: 4 }), false);
  assert.equal(needsStructureClipPlane({ clipY: 4, glb: sampleGlb, bakedCutawayY: 2 }), true);
  assert.equal(needsStructureClipPlane({ clipY: 0 }), true);
  assert.equal(needsStructureClipPlane({ clipY: 0, glb: sampleGlb, bakedCutawayY: 0 }), false);

  const conflictSource = (sheet: 'exterior' | 'cutaway') => `ashfox 1
structure conflict_demo {
  size = (6b, 8b, 6b);
  palette { base = stone; }
  box { from = (0b, 0b, 0b); to = (5b, 3b, 5b); block = base; }
  preview bad {
    sheet = ${sheet};
    cutaway = 4;
  }
}
`;
  const basePrepared = prepare(sealObservation({ file: houseFile }), { previewViews: ['slice'] });
  const conflictCases: {
    readonly label: string;
    readonly viewName: string;
    readonly source: string;
    readonly line: number;
    readonly preview: {
      readonly name: string;
      readonly kind?: 'gif';
      readonly mode?: 'build';
      readonly sheet?: 'exterior' | 'cutaway';
      readonly cutaway: number;
    };
    readonly pattern: RegExp;
  }[] = [
    ...(['exterior', 'cutaway'] as const).map((sheet) => ({
      label: `${sheet}+cutaway`,
      viewName: 'bad',
      source: conflictSource(sheet),
      line: 8,
      preview: { name: 'bad', sheet, cutaway: 4 },
      pattern: new RegExp(`sheet = "${sheet}" cannot specify cutaway`),
    })),
    {
      label: 'build_gif+cutaway',
      viewName: 'build_gif',
      source: `ashfox 1
structure conflict_demo {
  size = (6b, 8b, 6b);
  palette { base = stone; }
  box { from = (0b, 0b, 0b); to = (5b, 3b, 5b); block = base; }
  preview build_gif {
    kind = gif;
    mode = build;
    cutaway = 4;
  }
}
`,
      line: 9,
      preview: { name: 'build_gif', kind: 'gif', mode: 'build', cutaway: 4 },
      pattern:
        /kind = "gif" and mode = "build" cannot specify cutaway; omit cutaway .*mode = "turntable" or kind = "still"/,
    },
  ];
  for (const c of conflictCases) {
    assert.throws(
      () =>
        prepare(
          sealObservation({
            libraries: [{ name: 'std' }],
            source: c.source,
            name: 'conflict.ashfox',
          }),
        ),
      (err: unknown) => {
        const diag = (
          err as {
            code?: string;
            diagnostics?: {
              code: string;
              message: string;
              file?: string;
              location?: { line: number; column: number };
            }[];
          }
        ).diagnostics?.[0];
        assert.equal((err as { code?: string }).code, 'declaration.contract');
        assert.ok(diag);
        assert.equal(diag.code, 'declaration.contract');
        assert.equal(diag.file, 'conflict.ashfox');
        assert.equal(diag.location?.line, c.line);
        assert.equal(diag.location?.column, 5);
        assert.match(diag.message, c.pattern);
        return true;
      },
      `expected early declaration rejection for ${c.label}`,
    );
    let rendererCalls = 0;
    const guardRenderer = {
      start: async () => {
        rendererCalls += 1;
      },
      evaluate: async () => {
        rendererCalls += 1;
        return { mime: 'image/png', data: '' };
      },
    } as unknown as ChromeRenderer;
    await assert.rejects(
      () =>
        renderMedia(
          {
            ...basePrepared,
            declarations: {
              ...basePrepared.declarations,
              previews: [c.preview],
            },
          },
          c.viewName,
          guardRenderer,
          new AbortController().signal,
        ),
      (err: unknown) => {
        assert.ok(err instanceof BuildFailure);
        assert.equal(err.code, 'observe.option');
        assert.equal(err.exitCode, 2);
        assert.match(err.message, c.pattern);
        return true;
      },
      `expected early renderMedia rejection for resolved ${c.label}`,
    );
    assert.equal(rendererCalls, 0, `${c.label} must reject before launching renderer`);
  }
};

const structures = showcasePackageEntries('structures');
assert.ok(structures.length >= 3);
void withTempDir('ashfox-structbuild-', async (temp) => {
  await testStructureBlockSettingsCli(temp);
  await testStructureCutawayObservation(path.join(temp, 'block_settings'), {
    maxColors: 2,
  });
  await testStandaloneStructureChecks(temp);
  await testRejectsInvalidInteriorTargets(temp, structures[0]!);
  await buildStructures(path.join(temp, 'structures'), structures);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
