import assert from 'node:assert/strict';
import {
  emptyHooksDocument,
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
import {
  exportModelProductToGlb as exportProductGlb,
  makeDirectoryConfig,
} from '../project/harness';
import { armorJoints, compileActors, rigImport } from '../support/actors';
import { compileDirectoryWorkspace } from '../support/camera';
import { registerTest } from '../support/pending';
import { loadStdLibsCached } from '../support/stdlibs';
import { assertValidGlb as validateGlb, parseGlbJson, SELF_CONTAINED_GLB_OPTIONS } from './fixture';

const exportModelProductToGlb = async (
  prod: Extract<
    Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>['products'][number],
    { kind: 'model' }
  >,
) => {
  const { bytes } = await exportProductGlb(prod, {
    modelPath: prod.entry.entryName,
    exportOptions: {
      hooks: prod.hooks,
      rigContract: prod.telemetry?.rigContract,
      rigSockets: prod.telemetry?.rigSockets,
    },
  });
  return { bytes, gltf: parseGlbJson<GltfDocument>(bytes) };
};

const assertBoneParentedAnchor = (
  gltf: GltfDocument,
  socketId: string,
  expectedBone: string,
  expectedSchema: string,
  label: string,
): void => {
  const anchorIdx = gltf.nodes.findIndex((n) => n.name === `anchor_${socketId}`);
  assert.ok(anchorIdx >= 0, `${label}: missing anchor_${socketId}`);
  const boneIdx = gltf.nodes.findIndex(
    (n) =>
      (n.extras?.ashfoxId === expectedBone || n.name === expectedBone) &&
      (n.extras?.ashfoxKind === undefined || n.extras.ashfoxKind === 'bone'),
  );
  assert.ok(boneIdx >= 0 && gltf.nodes[boneIdx]!.children?.includes(anchorIdx), label);
  const hook = gltf.nodes[anchorIdx]!.extras?.ashfox?.hook as { schema?: string } | undefined;
  assert.equal(hook?.schema, expectedSchema, label);
};

const armorPieceSource = (rig: string, slot: string, clearance: number, setId?: string) => `ashfox 1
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
    requires rig skeleton: armor_slots.ArmorPieceRig; requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube shell { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  use shell : Shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; }
  meta armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; ${setId ? `set_id = "${setId}";` : ''} }
}`;

registerTest(
  (async () => {
    const actors = new Map(compileActors().map((p) => [p.entry.entryName, p]));
    const footman = await exportModelProductToGlb(actors.get('bipedskeleton')!);
    for (const [slotId, boneId] of Object.entries(armorJoints('biped'))) {
      assertBoneParentedAnchor(footman.gltf, slotId, boneId, 'rig.socket', 'bipedskeleton');
    }
    const footmanRig = footman.gltf.scenes[0]?.extras?.ashfox?.rig;
    assert.equal(footmanRig?.contract, 'BipedRig');
    assert.deepEqual(readGlbAshfoxMeta(footman.bytes).rig, footmanRig);
    await validateGlb(footman.bytes, 'bipedskeleton', {
      ...SELF_CONTAINED_GLB_OPTIONS,
      allowWarnings: false,
    });

    const quad = await exportModelProductToGlb(actors.get('lumber')!);
    for (const [slotId, boneId] of Object.entries(armorJoints('quadruped'))) {
      assertBoneParentedAnchor(quad.gltf, slotId, boneId, 'rig.socket', 'lumber');
    }
    assert.equal(quad.gltf.scenes[0]?.extras?.ashfox?.rig?.contract, 'QuadrupedRig');
    await validateGlb(quad.bytes, 'lumber', {
      ...SELF_CONTAINED_GLB_OPTIONS,
      allowWarnings: false,
    });

    const cfg = makeDirectoryConfig({
      name: 'rig_socket_glb_test',
      packageName: 'models',
      root: 'assets/models',
      entries: [{ name: 'test_piece', path: 'plate_chest.ashfox' }],
    });
    const pieceComp = compileDirectoryWorkspace(
      cfg,
      [
        {
          path: 'assets/models/plate_chest.ashfox',
          source: armorPieceSource('BipedRig', 'armor_chest', 0.5, 'iron_plate'),
        },
      ],
      loadStdLibsCached(),
    );
    assert.ok(pieceComp.ok);
    const pieceProd = pieceComp.products.find((p) => p.kind === 'model')!;
    const bipedPiece = await exportModelProductToGlb(pieceProd);
    assertBoneParentedAnchor(bipedPiece.gltf, 'mount', 'root', 'rig.anchor', 'plate_chest');
    const expectedArmor: ModelArmorMeta = {
      rig: 'BipedRig',
      slot: 'armor_chest',
      clearanceU: 0.5,
      setId: 'iron_plate',
    };
    assert.deepEqual(readGlbAshfoxMeta(bipedPiece.bytes).armor, expectedArmor);
    await validateGlb(bipedPiece.bytes, 'plate_chest', {
      ...SELF_CONTAINED_GLB_OPTIONS,
      allowWarnings: false,
    });

    // GameAssetManifest propagation & closed-contract rejection.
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
    const manifestJson = JSON.parse(
      Buffer.from(packed.find((f) => f.path.endsWith('manifest.json'))!.bytes).toString('utf8'),
    );
    const manifest = readGameAssetManifest(manifestJson);
    const footmanEntry = manifest.assets.find((a) => a.id === 'footman');
    const pieceEntry = manifest.assets.find((a) => a.id === 'plate_chest');
    assert.ok(footmanEntry?.kind === 'model' && pieceEntry?.kind === 'model');
    assert.deepEqual(footmanEntry.rig, footmanRig as ModelRigMeta);
    assert.deepEqual(pieceEntry.armor, expectedArmor);

    const badRig = structuredClone(manifestJson);
    badRig.assets[0].rig = { contract: 'BipedRig', slots: ['armor_head', 'armor_head'] };
    assert.throws(() => readGameAssetManifest(badRig), /duplicates slot 'armor_head'/);
    const badArmor = structuredClone(manifestJson);
    badArmor.assets[1].armor = { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0, extra: 1 };
    assert.throws(() => readGameAssetManifest(badArmor), /unknown field 'extra'/);

    // Zero bone-name heuristic fallback & conflicting socket fail-closed.
    const doc = {
      asset: { version: '2.0', generator: 'test' },
      scene: 0 as const,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: 'root', children: [1], extras: { ashfoxId: 'root', ashfoxKind: 'bone' as const } },
        { name: 'head', extras: { ashfoxId: 'head', ashfoxKind: 'bone' as const } },
      ] as GltfNode[],
    } as GltfDocument;
    assert.equal(appendHooksToGltfDocument(doc, undefined, { unitScale: 1 / 16 }), doc);
    const sock = {
      id: 'armor_crest',
      contract: 'ArmorSlot',
      jointId: 'head',
      origin: [0, 4, 0] as const,
    };
    const out = appendHooksToGltfDocument(doc, undefined, {
      unitScale: 1 / 16,
      rigContract: 'BossMultiRig',
      rigSockets: [sock],
    });
    const anchor = out.extras?.ashfox?.hooks?.anchors.find((a) => a.id === 'armor_crest')!;
    assert.throws(
      () =>
        appendHooksToGltfDocument(
          doc,
          { ...emptyHooksDocument('boss'), anchors: [{ ...anchor, schema: 'std.slot' }] },
          { unitScale: 1 / 16, rigContract: 'BossMultiRig', rigSockets: [sock] },
        ),
      /conflicts with declared rig socket/,
    );
  })(),
);
