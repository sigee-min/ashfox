import { registerTest } from '../support/pending';
import { rigImport, armorJoints, compileActors } from '../support/actors';
import assert from 'node:assert/strict';

import {
  compileProjectBundleResolved,
  emptyHooksDocument,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  openAssetProject,
  parseGlbContainer,
  rasterizeTexture,
  readExportAdapterInput,
  readGlbAshfoxMeta,
  type HooksDocument,
  type ModelArmorMeta,
  type ModelRigMeta,
} from '../../src';
import { quatFromMat4 } from '../../src/animation/quat';
import { multiplyMat4, trsMat4 } from '../../src/export/targets/gltf/mesh/transform';
import { canonicalQuaternionFromEuler } from '../../src/model/transform';
import { eyePalette, smallFace, smallHead } from '../support/eyes';
import { compileDirectoryWorkspace } from '../support/camera';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { compileGamePack } from '../../../asset-build/src/packs/game/compile';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { digest } from '../../../asset-build/src/shared/digest';
import type { CatalogAsset } from '../../../asset-build/src/bundle/contract';
import { loadStdLibsCached } from '../support/stdlibs';
import { assertValidGlb as validateGlb, SELF_CONTAINED_GLB_OPTIONS } from './fixture';

const bipedSlots = armorJoints('biped'),
  quadSlots = armorJoints('quadruped');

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

const compileModelToGlb = async (
  entryName: string,
  entryPath: string,
  source: string,
): Promise<{ readonly bytes: Uint8Array; readonly gltf: GltfDocument }> => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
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
  const compiled = compileDirectoryWorkspace(
    cfg,
    [{ path: `assets/models/${entryPath}`, source }],
    loadStdLibsCached(),
  );
  if (!compiled.ok) assert.fail(JSON.stringify(compiled.diagnostics));
  const prod = compiled.products.find((p) => p.kind === 'model');
  assert.ok(prod?.kind === 'model');
  return exportModelProductToGlb(prod);
};

const assertValidGlb = async (bytes: Uint8Array, label: string): Promise<void> => {
  await validateGlb(bytes, label, { ...SELF_CONTAINED_GLB_OPTIONS, allowWarnings: false });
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
  ${rigImport(rig)}
  resource PieceSurface : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
  surface plate_skin: PieceSurface {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); }
      chart plate { layout = box; fill = steel; grain = soft; }
    }
  }
  component Shell {
    requires rig skeleton: armor_slots.ArmorPieceRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube shell { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  use shell : Shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; }
  meta armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; ${setId ? `set_id = "${setId}";` : ''} }
}
`;

const main = async (): Promise<void> => {
  const actors = new Map(compileActors().map((product) => [product.entry.entryName, product]));
  const exportActor = (name: string) => exportModelProductToGlb(actors.get(name)!);

  // 1. BipedRig (bipedskeleton): all 14 armor_* slots + 4 mount sockets, zero duplicates, valid GLB.
  const footman = await exportActor('bipedskeleton');
  assert.ok(footman);
  assertNoDuplicateAnchors(footman.gltf, 'bipedskeleton');
  for (const [slotId, boneId] of Object.entries(bipedSlots)) {
    assertBoneParentedAnchor(footman.gltf, slotId, boneId, 'rig.socket', 'bipedskeleton');
  }
  for (const [slotId, boneId] of [
    ['main_hand', 'weapon'],
    ['off_hand', 'left_hand'],
    ['back_mount', 'chest'],
    ['head_mount', 'head'],
  ] as const) {
    assertBoneParentedAnchor(footman.gltf, slotId, boneId, 'rig.socket', 'bipedskeleton');
  }
  const footmanRig = footman.gltf.scenes[0]?.extras?.ashfox?.rig;
  assert.equal(footmanRig?.contract, 'BipedRig');
  assert.equal(footmanRig?.slots.length, 18);
  assert.deepEqual(footman.gltf.extras?.ashfox?.rig, footmanRig);
  assert.deepEqual(readGlbAshfoxMeta(footman.bytes).rig, footmanRig);
  await assertValidGlb(footman.bytes, 'bipedskeleton');

  // 2. QuadrupedRig (lumber & stride): all 9 barding slots + saddle, zero duplicates, valid GLB.
  for (const quadName of ['lumber', 'stride'] as const) {
    const quad = await exportActor(quadName);
    assert.ok(quad);
    assertNoDuplicateAnchors(quad.gltf, quadName);
    for (const [slotId, boneId] of Object.entries(quadSlots)) {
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

  // 4. Direct appendHooksToGltfDocument: custom rigSockets emit exact bone-local pose.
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
    'only compiled rigSockets may emit anchor nodes',
  );
  const crestNode = customOut.nodes.find((n) => n.name === 'anchor_armor_crest')!;
  assert.ok(Math.abs((crestNode.translation?.[1] ?? 0) - 0.25) < 1e-6);
  assert.deepEqual(customOut.scenes[0]?.extras?.ashfox?.rig, {
    contract: 'BossMultiRig',
    slots: ['armor_crest'],
  });

  // Zero bone-name heuristic fallback: absent rigSockets on humanoid bone names emits nothing.
  const noSocketOut = appendHooksToGltfDocument(customDoc, undefined, { unitScale: 1 / 16 });
  assert.equal(noSocketOut, customDoc, 'absent rigSockets must return input document unchanged');
  assert.equal(
    noSocketOut.nodes.some((n) => n.name?.startsWith('anchor_')),
    false,
    'bone-name heuristics must not synthesize anchor nodes',
  );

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
    (f) => f.path === 'manifest.json' || f.path.endsWith('/manifest.json'),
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
  assert.throws(() => readGameAssetManifest(badRig), /duplicates slot 'armor_head'/);
  const badArmor = structuredClone(manifestJson);
  badArmor.assets[1].armor = { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0, extra: 1 };
  assert.throws(() => readGameAssetManifest(badArmor), /unknown field 'extra'/);

  // Rotated rig socket pose parity, reuse, and fail-closed conflict rejection.
  testRotatedSocketPoseAndReuse();

  // Std spin motions keep monotonic full turns on Minecraft targets.
  await testStdSpinFullTurns();
};

const testRotatedSocketPoseAndReuse = (): void => {
  const SIN45 = Math.SQRT1_2;
  const near = (a: number, b: number, label: string, eps = 1e-5) =>
    assert.ok(Math.abs(a - b) <= eps, `${label}: ${a} != ${b}`);
  const makeDoc = (): GltfDocument =>
    ({
      asset: { version: '2.0', generator: 'test' },
      scene: 0 as const,
      scenes: [{ nodes: [0] }],
      nodes: [
        {
          name: 'root',
          children: [1, 2],
          extras: { ashfoxId: 'root', ashfoxKind: 'bone' as const },
        },
        {
          name: 'head',
          translation: [0, 2, 0] as [number, number, number],
          rotation: [0, 0, SIN45, SIN45] as [number, number, number, number],
          extras: { ashfoxId: 'head', ashfoxKind: 'bone' as const },
        },
        { name: 'chest', extras: { ashfoxId: 'chest', ashfoxKind: 'bone' as const } },
      ] as GltfNode[],
    }) as GltfDocument;
  const rotatedSocket = {
    id: 'armor_crest',
    contract: 'ArmorSlot',
    jointId: 'head',
    origin: [0, 4, 0] as const,
    xAxis: [0, 0, -1] as const,
    upAxis: [0, 1, 0] as const,
    zAxis: [1, 0, 0] as const,
  };
  const out = appendHooksToGltfDocument(makeDoc(), undefined, {
    unitScale: 1 / 16,
    rigContract: 'BossMultiRig',
    rigSockets: [rotatedSocket],
  });
  const headNode = out.nodes[1]!;
  const crestIdx = out.nodes.findIndex((n) => n.name === 'anchor_armor_crest');
  assert.ok(crestIdx >= 0 && headNode.children?.includes(crestIdx));
  const crestNode = out.nodes[crestIdx]!;
  const nodeWorld = multiplyMat4(
    trsMat4(headNode.translation!, headNode.rotation!, [1, 1, 1]),
    trsMat4(crestNode.translation ?? [0, 0, 0], crestNode.rotation ?? [0, 0, 0, 1], [1, 1, 1]),
  );
  const hookAnchor = out.extras?.ashfox?.hooks?.anchors.find((a) => a.id === 'armor_crest')!;
  near(nodeWorld[12]!, -0.25, 'node world x');
  near(nodeWorld[13]!, 2, 'node world y');
  near(nodeWorld[14]!, 0, 'node world z');
  near(hookAnchor.position[0] / 16, nodeWorld[12]!, 'hook x');
  near(hookAnchor.position[1] / 16, nodeWorld[13]!, 'hook y');
  near(hookAnchor.position[2] / 16, nodeWorld[14]!, 'hook z');
  const nodeQ = quatFromMat4(nodeWorld);
  const hookQ = canonicalQuaternionFromEuler([
    hookAnchor.rotation[0],
    hookAnchor.rotation[1],
    hookAnchor.rotation[2],
  ]);
  assert.ok(
    [0, 1, 2, 3].every((i) => Math.abs(hookQ[i]! - nodeQ[i]!) <= 1e-5) ||
      [0, 1, 2, 3].every((i) => Math.abs(hookQ[i]! + nodeQ[i]!) <= 1e-5),
  );

  // Reuse with matching hooks and with pre-populated socket node.
  const reused = appendHooksToGltfDocument(
    makeDoc(),
    { ...emptyHooksDocument('boss'), anchors: [hookAnchor] },
    { unitScale: 1 / 16, rigContract: 'BossMultiRig', rigSockets: [rotatedSocket] },
  );
  assert.equal(reused.nodes.filter((n) => n.name === 'anchor_armor_crest').length, 1);
  assert.equal(
    reused.extras?.ashfox?.hooks?.anchors.filter((a) => a.id === 'armor_crest').length,
    1,
  );
  assert.deepEqual(reused.scenes[0]?.extras?.ashfox?.rig, {
    contract: 'BossMultiRig',
    slots: ['armor_crest'],
  });

  const prePop: GltfDocument = {
    ...makeDoc(),
    nodes: [
      ...makeDoc().nodes.map((n, i) => (i === 1 ? { ...n, children: [3] } : n)),
      { ...crestNode },
    ],
  };
  const reusedNoHooks = appendHooksToGltfDocument(prePop, undefined, {
    unitScale: 1 / 16,
    rigContract: 'BossMultiRig',
    rigSockets: [rotatedSocket],
  });
  assert.equal(reusedNoHooks.nodes.filter((n) => n.name === 'anchor_armor_crest').length, 1);
  assert.equal(
    (reusedNoHooks.extras?.ashfox?.hooks?.anchors ?? []).filter((a) => a.id === 'armor_crest')
      .length,
    1,
  );
  assert.deepEqual(reusedNoHooks.scenes[0]?.extras?.ashfox?.rig, {
    contract: 'BossMultiRig',
    slots: ['armor_crest'],
  });
  assert.deepEqual(reusedNoHooks.extras?.ashfox?.rig, {
    contract: 'BossMultiRig',
    slots: ['armor_crest'],
  });

  // Conflicting explicit anchor fails closed.
  for (const [label, anchor] of [
    ['schema', { ...hookAnchor, schema: 'std.slot' }],
    ['parent', { ...hookAnchor, bone: 'chest', parent: { kind: 'bone' as const, id: 'chest' } }],
    ['pose', { ...hookAnchor, position: [0, 16, 0] as const }],
    ['contract', { ...hookAnchor, props: { contract: 'WrongContract' } }],
  ] as const) {
    assert.throws(
      () =>
        appendHooksToGltfDocument(
          makeDoc(),
          { ...emptyHooksDocument('boss'), anchors: [anchor] },
          { unitScale: 1 / 16, rigContract: 'BossMultiRig', rigSockets: [rotatedSocket] },
        ),
      /conflicts with declared rig socket/,
      label,
    );
  }
};

const testStdSpinFullTurns = async (): Promise<void> => {
  const virtualLibs = loadStdLibsCached();
  const openSpinModel = (name: string, source: string) => {
    const compiled = compileDirectoryWorkspace(
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'stdspin',
        packages: [
          {
            name: 'app',
            root: 'assets',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name, path: `models/${name}.ashfox` }],
              modules: [],
              dependencies: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'dist/build' },
        exports: [],
      }),
      [{ path: `assets/models/${name}.ashfox`, source }],
      virtualLibs,
    );
    assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
    const product = compiled.ok ? compiled.products[0] : undefined;
    assert.ok(product?.kind === 'model');
    const opened = openAssetProject({
      workspace: product.workspace,
      entry: product.entry,
      identity: { id: name, revision: 'rev1', createdAt: '2000-01-01T00:00:00.000Z' },
    });
    assert.ok(opened.ok);
    return opened.project;
  };
  type McEnvelope = { readonly vector?: readonly number[]; readonly post?: readonly number[] };
  type McKey = readonly number[] | McEnvelope;
  const axisValues = (channel: unknown, axis: number): readonly number[] => {
    assert.ok(channel && typeof channel === 'object' && !Array.isArray(channel));
    return Object.entries(channel as Record<string, McKey>)
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(
        ([, k]) =>
          (Array.isArray(k) ? k : ((k as McEnvelope).post ?? (k as McEnvelope).vector))![axis]!,
      );
  };
  const spinCases = [
    {
      name: 'stdbiped',
      source: `ashfox 1\nmodel stdbiped {\n  import "std/model/rig/biped" as r;\n  import "std/model/motion/humanoid/locomotion" as m;\n  settings { density = 16; forward = north; profile = prop; }\n  skeleton = r.BipedSkeleton;\n  motions = [m.biped_dodge_roll];\n  resource S : surface_contract { chart portrait { layout = box; coverage = opaque; } chart b { layout = box; coverage = opaque; } material = opaque; }\n  surface skin: S { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { ${eyePalette} void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart b { layout = box; fill = tone; } ${smallFace} ${smallHead} } }\n  component C { requires rig s: r.BipedRig; requires surface u: S; bind bone pelvis to s.pelvis; bind bone head to s.head; geometry { bone head { cube skull { at = (-1u, 23u, -1u); size = (2u, 2u, 2u); surface = u.portrait; } } bone pelvis { cube c { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.b; } } } }\n  use main : C { s = r.BipedRig; u = skin; }\n}`,
      bones: ['pelvis'],
      axis: 0,
      turns: 1,
    },
    {
      name: 'rotor_spin',
      source: `ashfox 1\nmodel rotor_spin {\n  settings { density = 16; forward = north; profile = prop; }\n  resource R : rig_contract { joint root { parent = none; role = root; channels = (position, rotation); } joint rotor_1 { parent = root; role=prop;attachment=joint; channels = rotation; } joint rotor_2 { parent = root; role=prop;attachment=joint; channels = rotation; } }\n  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } bind rotor_1 { parent_origin = (4u, 4u, 0u); } bind rotor_2 { parent_origin = (-4u, 4u, 0u); } }\n  skeleton = S;\n  motion hover : R { duration = 1.0s; fps = 24; loop = loop; track rotor_1.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (0deg, 360deg, 0deg) linear; key 1.0s = (0deg, 720deg, 0deg) linear; } track rotor_2.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 0.5s = (0deg, 360deg, 0deg) linear; key 1.0s = (0deg, 720deg, 0deg) linear; } }\n  motions = [hover];\n  resource Srf : surface_contract { chart b { layout = box; coverage = opaque; } material = opaque; }\n  surface skin: Srf { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart b { layout = box; fill = tone; } } }\n  component C { requires rig s: R; requires surface u: Srf; bind bone root to s.root; bind bone rotor_1 to s.rotor_1; bind bone rotor_2 to s.rotor_2; geometry { bone root { cube hub { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = u.b; } bone rotor_1 { cube b1 { at = (3u, 3u, -1u); size = (2u, 2u, 2u); surface = u.b; } } bone rotor_2 { cube b2 { at = (-5u, 3u, -1u); size = (2u, 2u, 2u); surface = u.b; } } } } }\n  use main : C { s = R; u = skin; }\n}`,
      bones: ['rotor_1', 'rotor_2'],
      axis: 1,
      turns: 2,
    },
  ];
  for (const entry of spinCases) {
    const project = openSpinModel(entry.name, entry.source);
    for (const target of ['bedrock', 'geckolib5'] as const) {
      const bundle = await compileProjectBundleResolved(
        project,
        readExportAdapterInput({ target, namespace: 'ashfox', modelPath: `entity/${entry.name}` }),
        { resolveBlob: async () => null },
      );
      const file = bundle.files.find(
        (item) => item.kind === 'json' && /animation/u.test(item.path),
      );
      assert.ok(file?.kind === 'json');
      const [animation] = Object.values(
        (
          JSON.parse(file.text) as {
            animations: Record<string, { bones: Record<string, { rotation?: unknown }> }>;
          }
        ).animations,
      );
      assert.ok(animation);
      for (const bone of entry.bones) {
        const rotation = animation.bones[bone]?.rotation;
        const vals = axisValues(rotation, entry.axis);
        const dir = Math.sign(vals[vals.length - 1]! - vals[0]!);
        assert.notEqual(dir, 0);
        vals.slice(1).forEach((v, i) => assert.ok((v - vals[i]!) * dir > 0));
        assert.ok(Math.abs(Math.abs(vals[vals.length - 1]! - vals[0]!) - 360 * entry.turns) < 1e-3);
        for (const otherAxis of [0, 1, 2].filter((a) => a !== entry.axis)) {
          assert.ok(axisValues(rotation, otherAxis).every((v) => Math.abs(v) < 1e-3));
        }
      }
    }
  }
};

registerTest(main());
