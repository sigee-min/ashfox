import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BIPED_ARMOR_SLOTS,
  QUADRUPED_ARMOR_SLOTS,
  compileDirectoryWorkspace,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  openAssetProject,
  parseGlbContainer,
  rasterizeTexture,
  readGlbAshfoxMeta,
  type ModelArmorMeta,
  type ModelRigMeta,
} from '../../src';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { compileGamePack } from '../../../asset-build/src/packs/game/compile';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { digest } from '../../../asset-build/src/shared/digest';
import type { CatalogAsset } from '../../../asset-build/src/bundle/contract';

const validator = require('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ issues: { numErrors: number; numWarnings: number; messages: unknown[] } }>;
};

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const loadStdFiles = (): { path: string; source: string }[] => {
  const out: { path: string; source: string }[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.name.endsWith('.ashfox')) {
        out.push({ path: `library/std/${rel}`, source: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(path.join(REPO_ROOT, 'library', 'std'), '');
  return out;
};

const STD_FILES = loadStdFiles();

const SHOWCASE_DIR = path.join(REPO_ROOT, 'showcase');

const readShowcaseDir = (relDir: string): { path: string; source: string }[] => {
  const dir = path.join(SHOWCASE_DIR, relDir);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ashfox'))
    .map((f) => ({
      path: `${relDir}/${f}`,
      source: fs.readFileSync(path.join(dir, f), 'utf8'),
    }));
};

const exportModelProductToGlb = async (
  prod: Extract<
    Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>['products'][number],
    { kind: 'model' }
  >,
): Promise<{ readonly bytes: Uint8Array; readonly gltf: GltfDocument }> => {
  const entryName = prod.entry.entryName;
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: entryName, revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) throw new Error('open failed');
  const doc = opened.project.document;
  const textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
  const bundle = await exportProductionProjectResolved(
    opened.project,
    { target: 'glb', modelPath: entryName },
    {
      hooks: prod.hooks,
      rigContract: prod.telemetry?.rigContract,
      rigSockets: prod.telemetry?.rigSockets,
      resolveBlob: async (ref) => {
        const tex = textures.get(ref.key);
        return tex
          ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, tex)), contentType: 'image/png' }
          : null;
      },
    },
  );
  const glbFile = bundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  assert.ok(glbFile?.kind === 'binary');
  const parsed = parseGlbContainer<GltfDocument>(glbFile.data);
  assert.ok(parsed);
  return { bytes: glbFile.data, gltf: parsed.gltf };
};

const compileShowcaseModels = async (
  names: readonly string[],
): Promise<ReadonlyMap<string, { readonly bytes: Uint8Array; readonly gltf: GltfDocument }>> => {
  const rawCfg = JSON.parse(
    fs.readFileSync(path.join(SHOWCASE_DIR, '.ashfoxworkspace'), 'utf8'),
  ) as {
    packages: Array<{
      name: string;
      root: string;
      manifest: { modules?: Array<{ subpath: string; path: string }>; [k: string]: unknown };
    }>;
  };
  const mercPkg = rawCfg.packages.find((p) => p.name === 'merc_melee')!;
  const mercFiles = readShowcaseDir(mercPkg.root);
  const reachableMerc = new Set([
    'merc_gear.ashfox',
    'merc_motion.ashfox',
    'footman_motion.ashfox',
    'footman_shield.ashfox',
    'merc_react.ashfox',
  ]);
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'showcase_rig_socket_test',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [{ name: 'merc_melee' }],
          entries: names.map((n) => ({ name: n, path: `${n}.ashfox` })),
          modules: [],
        },
      },
      {
        ...mercPkg,
        manifest: {
          ...mercPkg.manifest,
          modules: (mercPkg.manifest.modules ?? []).filter((m) => reachableMerc.has(m.path)),
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const modelFiles = names.map((n) => ({
    path: `assets/models/${n}.ashfox`,
    source: fs.readFileSync(path.join(SHOWCASE_DIR, 'assets', 'models', `${n}.ashfox`), 'utf8'),
  }));
  const compiled = compileDirectoryWorkspace(cfg, [
    ...STD_FILES,
    ...modelFiles,
    ...mercFiles.filter((f) => reachableMerc.has(path.basename(f.path))),
  ]);
  if (!compiled.ok) assert.fail(JSON.stringify(compiled.diagnostics));
  const out = new Map<string, { readonly bytes: Uint8Array; readonly gltf: GltfDocument }>();
  for (const prod of compiled.products) {
    if (prod.kind === 'model') out.set(prod.entry.entryName, await exportModelProductToGlb(prod));
  }
  return out;
};

const compileModelToGlb = async (
  entryName: string,
  entryPath: string,
  source: string,
): Promise<{ readonly bytes: Uint8Array; readonly gltf: GltfDocument }> => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'rig_socket_glb_test',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path: entryPath }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const compiled = compileDirectoryWorkspace(cfg, [
    ...STD_FILES,
    { path: `assets/models/${entryPath}`, source },
  ]);
  if (!compiled.ok) assert.fail(JSON.stringify(compiled.diagnostics));
  const prod = compiled.products.find((p) => p.kind === 'model');
  assert.ok(prod?.kind === 'model');
  return exportModelProductToGlb(prod);
};

const assertValidGlb = async (bytes: Uint8Array, label: string): Promise<void> => {
  const report = await validator.validateBytes(bytes, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(report.issues.numErrors, 0, `${label} errors: ${JSON.stringify(report.issues)}`);
  assert.equal(report.issues.numWarnings, 0, `${label} warnings: ${JSON.stringify(report.issues)}`);
};

const assertNoDuplicateAnchors = (gltf: GltfDocument, label: string): void => {
  const anchorNames = gltf.nodes
    .map((n) => n.name)
    .filter((n): n is string => Boolean(n && n.startsWith('anchor_')));
  assert.equal(
    new Set(anchorNames).size,
    anchorNames.length,
    `${label} has duplicate anchor nodes: ${anchorNames.join(', ')}`,
  );
};

const assertBoneParentedAnchor = (
  gltf: GltfDocument,
  socketId: string,
  expectedBone: string,
  expectedSchema: string,
  label: string,
): void => {
  const anchorName = `anchor_${socketId}`;
  const anchorIdx = gltf.nodes.findIndex((n) => n.name === anchorName);
  assert.ok(anchorIdx >= 0, `${label}: missing ${anchorName}`);
  const boneIdx = gltf.nodes.findIndex(
    (n) =>
      (n.extras?.ashfoxId === expectedBone || n.name === expectedBone) &&
      (n.extras?.ashfoxKind === undefined || n.extras.ashfoxKind === 'bone'),
  );
  assert.ok(boneIdx >= 0, `${label}: missing bone ${expectedBone}`);
  assert.ok(
    gltf.nodes[boneIdx]!.children?.includes(anchorIdx),
    `${label}: ${anchorName} (idx ${anchorIdx}) not parented to bone ${expectedBone} (idx ${boneIdx})`,
  );
  const hook = gltf.nodes[anchorIdx]!.extras?.ashfox?.hook as
    { kind?: string; id?: string; schema?: string; bone?: string } | undefined;
  assert.equal(hook?.kind, 'anchor', `${label}: ${anchorName} hook.kind`);
  assert.equal(hook?.id, socketId, `${label}: ${anchorName} hook.id`);
  assert.equal(hook?.schema, expectedSchema, `${label}: ${anchorName} hook.schema`);
  assert.equal(hook?.bone, expectedBone, `${label}: ${anchorName} hook.bone`);
};

const armorPieceSource = (
  rig: string,
  slot: string,
  clearance: number,
  setId?: string,
): string => `ashfox 1
model test_piece {
  import "std/model/armor/slots" as armor_slots;
  surface contract PieceSurface { chart plate box { coverage = opaque; } material = opaque; }
  surface plate_skin: PieceSurface {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); }
      chart plate box { fill = steel; grain = soft; }
    }
  }
  component Shell {
    requires rig skeleton: armor_slots.ArmorPieceRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube shell { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  use Shell as shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; }
  meta armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; ${setId ? `set_id = "${setId}";` : ''} }
}
`;

const main = async (): Promise<void> => {
  const showcase = await compileShowcaseModels(['sellsword_footman', 'war_horse', 'timber_wolf']);

  // 1. BipedRig (sellsword_footman): all 14 armor_* slots + 4 mount sockets, zero duplicates, valid GLB.
  const footman = showcase.get('sellsword_footman')!;
  assert.ok(footman);
  assertNoDuplicateAnchors(footman.gltf, 'sellsword_footman');
  for (const [slotId, boneId] of Object.entries(BIPED_ARMOR_SLOTS)) {
    assertBoneParentedAnchor(footman.gltf, slotId, boneId, 'rig.socket', 'sellsword_footman');
  }
  for (const [slotId, boneId] of [
    ['main_hand', 'weapon'],
    ['off_hand', 'left_hand'],
    ['back_mount', 'chest'],
    ['head_mount', 'head'],
  ] as const) {
    assertBoneParentedAnchor(footman.gltf, slotId, boneId, 'rig.socket', 'sellsword_footman');
  }
  const footmanRig = footman.gltf.scenes[0]?.extras?.ashfox?.rig;
  assert.equal(footmanRig?.contract, 'BipedRig');
  assert.equal(footmanRig?.slots.length, 18);
  assert.deepEqual(footman.gltf.extras?.ashfox?.rig, footmanRig);
  assert.deepEqual(readGlbAshfoxMeta(footman.bytes).rig, footmanRig);
  await assertValidGlb(footman.bytes, 'sellsword_footman');

  // 2. QuadrupedRig (war_horse & timber_wolf): all 9 barding slots + saddle, zero duplicates, valid GLB.
  for (const quadName of ['war_horse', 'timber_wolf'] as const) {
    const quad = showcase.get(quadName)!;
    assert.ok(quad);
    assertNoDuplicateAnchors(quad.gltf, quadName);
    for (const [slotId, boneId] of Object.entries(QUADRUPED_ARMOR_SLOTS)) {
      assertBoneParentedAnchor(quad.gltf, slotId, boneId, 'rig.socket', quadName);
    }
    assertBoneParentedAnchor(quad.gltf, 'saddle', 'spine', 'rig.socket', quadName);
    const quadRig = quad.gltf.scenes[0]?.extras?.ashfox?.rig;
    assert.equal(quadRig?.contract, 'QuadrupedRig');
    assert.equal(quadRig?.slots.length, 10);
    assert.deepEqual(quad.gltf.extras?.ashfox?.rig, quadRig);
    assert.deepEqual(readGlbAshfoxMeta(quad.bytes).rig, quadRig);
    await assertValidGlb(quad.bytes, quadName);
  }

  // 3. Standalone armor pieces (BipedRig with setId + QuadrupedRig without setId): anchor_mount + extras.ashfox.armor.
  const bipedPiece = await compileModelToGlb(
    'test_piece',
    'plate_chest.ashfox',
    armorPieceSource('BipedRig', 'armor_chest', 0.5, 'iron_plate'),
  );
  assertNoDuplicateAnchors(bipedPiece.gltf, 'plate_chest');
  assertBoneParentedAnchor(bipedPiece.gltf, 'mount', 'root', 'rig.anchor', 'plate_chest');
  const expectedBipedArmor: ModelArmorMeta = {
    rig: 'BipedRig',
    slot: 'armor_chest',
    clearanceU: 0.5,
    setId: 'iron_plate',
  };
  assert.deepEqual(bipedPiece.gltf.scenes[0]?.extras?.ashfox?.armor, expectedBipedArmor);
  assert.deepEqual(bipedPiece.gltf.extras?.ashfox?.armor, expectedBipedArmor);
  assert.deepEqual(bipedPiece.gltf.scenes[0]?.extras?.ashfox?.rig, {
    contract: 'ArmorPieceRig',
    slots: [],
  });
  assert.deepEqual(readGlbAshfoxMeta(bipedPiece.bytes).armor, expectedBipedArmor);
  await assertValidGlb(bipedPiece.bytes, 'plate_chest');

  const quadPiece = await compileModelToGlb(
    'test_piece',
    'barding_head.ashfox',
    armorPieceSource('QuadrupedRig', 'armor_head', 0.35),
  );
  assertNoDuplicateAnchors(quadPiece.gltf, 'barding_head');
  assertBoneParentedAnchor(quadPiece.gltf, 'mount', 'root', 'rig.anchor', 'barding_head');
  assert.deepEqual(quadPiece.gltf.scenes[0]?.extras?.ashfox?.armor, {
    rig: 'QuadrupedRig',
    slot: 'armor_head',
    clearanceU: 0.35,
  });
  await assertValidGlb(quadPiece.bytes, 'barding_head');

  // 4. Direct appendHooksToGltfDocument: custom rigSockets suppress AUTO_HUMANOID_SOCKETS & emit exact bone-local pose.
  const SIN45 = Math.SQRT1_2;
  const customDoc = {
    asset: { version: '2.0', generator: 'test' },
    scene: 0 as const,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'root', children: [1], extras: { ashfoxId: 'root', ashfoxKind: 'bone' as const } },
      {
        name: 'head',
        translation: [0, 2, 0] as [number, number, number],
        rotation: [0, 0, SIN45, SIN45] as [number, number, number, number],
        extras: { ashfoxId: 'head', ashfoxKind: 'bone' as const },
      },
      { name: 'chest', extras: { ashfoxId: 'chest', ashfoxKind: 'bone' as const } },
      { name: 'left_hand', extras: { ashfoxId: 'left_hand', ashfoxKind: 'bone' as const } },
      { name: 'right_hand', extras: { ashfoxId: 'right_hand', ashfoxKind: 'bone' as const } },
    ] as GltfNode[],
  } as GltfDocument;
  const customOut = appendHooksToGltfDocument(customDoc, undefined, {
    unitScale: 1 / 16,
    rigContract: 'BossMultiRig',
    rigSockets: [{ id: 'armor_crest', contract: 'ArmorSlot', jointId: 'head', origin: [0, 4, 0] }],
  });
  assertNoDuplicateAnchors(customOut, 'BossMultiRig');
  assertBoneParentedAnchor(customOut, 'armor_crest', 'head', 'rig.socket', 'BossMultiRig');
  assert.equal(
    customOut.nodes.some((n) => n.name === 'anchor_main_hand'),
    false,
    'AUTO_HUMANOID_SOCKETS must not run when rigSockets is provided',
  );
  const crestNode = customOut.nodes.find((n) => n.name === 'anchor_armor_crest')!;
  assert.ok(Math.abs((crestNode.translation?.[1] ?? 0) - 0.25) < 1e-6);
  assert.deepEqual(customOut.scenes[0]?.extras?.ashfox?.rig, {
    contract: 'BossMultiRig',
    slots: ['armor_crest'],
  });

  // Legacy fallback: when rigSockets is absent on a humanoid rig, AUTO_HUMANOID_SOCKETS still runs.
  const legacyOut = appendHooksToGltfDocument(customDoc, undefined, { unitScale: 1 / 16 });
  assertNoDuplicateAnchors(legacyOut, 'legacy-humanoid');
  for (const id of ['main_hand', 'off_hand', 'back_mount', 'head_mount']) {
    assert.ok(
      legacyOut.nodes.some((n) => n.name === `anchor_${id}`),
      `legacy missing anchor_${id}`,
    );
  }

  // 5. GameAssetManifest propagation & closed-contract validation.
  const catalogAssets: CatalogAsset[] = [
    {
      id: 'footman',
      kind: 'model',
      directory: 'models',
      files: [
        {
          path: 'models/footman.glb',
          sha256: digest(footman.bytes),
          byteLength: footman.bytes.byteLength,
        },
      ],
      metadata: { clips: [] },
    },
    {
      id: 'plate_chest',
      kind: 'model',
      directory: 'models',
      files: [
        {
          path: 'models/plate_chest.glb',
          sha256: digest(bipedPiece.bytes),
          byteLength: bipedPiece.bytes.byteLength,
        },
      ],
      metadata: { clips: [] },
    },
  ];
  const packed = await compileGamePack(
    {
      name: 'armor_game_pack',
      format: 'game_assets',
      directory: 'dist/pack',
      archive: false,
      unitsPerMeter: 16,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      audio: 'wav',
      assets: [
        { source: 'footman', id: 'footman', path: 'models/footman' },
        { source: 'plate_chest', id: 'plate_chest', path: 'models/plate_chest' },
      ],
    },
    catalogAssets,
    [
      { path: 'models/footman.glb', bytes: footman.bytes },
      { path: 'models/plate_chest.glb', bytes: bipedPiece.bytes },
    ],
  );
  const manifestArtifact = packed.find(
    (f) => f.path === 'assets.json' || f.path.endsWith('/assets.json'),
  );
  assert.ok(manifestArtifact);
  const manifestJson = JSON.parse(Buffer.from(manifestArtifact.bytes).toString('utf8'));
  const manifest = readGameAssetManifest(manifestJson);
  assert.equal(manifest.format, 'ashfox-game-assets');
  assert.equal(manifest.version, 1);
  const footmanEntry = manifest.assets.find((a) => a.id === 'footman');
  const pieceEntry = manifest.assets.find((a) => a.id === 'plate_chest');
  assert.ok(footmanEntry?.kind === 'model' && pieceEntry?.kind === 'model');
  assert.deepEqual(footmanEntry.rig, footmanRig as ModelRigMeta);
  assert.equal(footmanEntry.armor, undefined);
  assert.deepEqual(pieceEntry.rig, { contract: 'ArmorPieceRig', slots: [] });
  assert.deepEqual(pieceEntry.armor, expectedBipedArmor);

  // Closed-contract negative checks on readGameAssetManifest.
  const badRig = structuredClone(manifestJson);
  badRig.assets[0].rig = { contract: 'BipedRig', slots: ['armor_head', 'armor_head'] };
  assert.throws(() => readGameAssetManifest(badRig), /Invalid rig slot/);
  const badArmor = structuredClone(manifestJson);
  badArmor.assets[1].armor = { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0, extra: 1 };
  assert.throws(() => readGameAssetManifest(badArmor), /Unexpected fields/);
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
