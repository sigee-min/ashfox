import assert from 'node:assert/strict';
import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import * as EngineCore from '../../src/index';
import {
  decodeStructureNbt,
  exportStructureGltfResolved,
  openAssetProject,
  parseStructureSource,
  type DirectoryFile,
  type DirectoryProduct,
} from '../../src/index';
import { ASHFOX_WORKSPACE_COMPILER_FINGERPRINT } from '../../src/project/workspace';
import { computeEntryBuildKey } from '../../src/project/workspace/hash';
import { sha256ByteDigest } from '../../src/provenance/digest';
import { workspaceFixture } from '../project/workspace/fixtures';
import { compileDirectoryWorkspace } from '../support/camera';
import { registerTest } from '../support/pending';
import { testStructureSource } from '../support/structuresource';
import { workspaceJson } from './asset/fixture';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    opts?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ) => Promise<{ issues: { numErrors: number; numWarnings: number; messages?: unknown[] } }>;
};

const BR_RULES = `ashfox 1
module br_rules {
  export schema LootSpawn : anchor { field tier : enum(common, rare, epic) = common; field chance : float(0..1) = 0.65; field table : string; target { minecraft = "minecraft:chest[facing=\${facing}]"; } }
  export schema StormShelter : volume { field shield_ratio : float(0..1) = 1.0; }
  export schema MeleeHitbox : cue { field arc_deg : deg(10..360) = 110deg; field damage : number = 20; }
  export schema AiHearing : meta { field radius : float(0..120); }
}`;
const CHEST_MODEL = `ashfox 1
model sword_actor {
  import "shared_modules/br_rules" as br;
  resource ActorRig : rig_contract { joint root { parent = none; role = root; channels = rotation; } joint hand_r { parent = root; role=end_limb;limb=arm;side=right; channels = rotation; } }
  skeleton ActorSkeleton : ActorRig { bind root { parent_origin = (0u, 0u, 0u); } bind hand_r { parent_origin = (4u, 8u, 0u); } }
  resource ActorSurface : surface_contract { chart base { layout = box; coverage = opaque; } chart blade { layout = box; coverage = opaque; } material = opaque; }
  surface bronze_blade: ActorSurface {
    material = opaque;
    texture atlas {
      density = 2; background = shade; background_alpha = 255;
      palette { shade = #2b303a; dark = (#1e222b, #2b303a, #3e4554); wood = (#5e3e22, #8b5a2b, #b87e47); steel = (#5c6678, #8d9bb0, #c8d4e6); }
      chart base { layout = box; fill = wood; grain = clustered; pattern border { paint = dark; width = 1px; edges = all; } }
      chart blade { layout = box; fill = steel; grain = soft; pattern border { paint = wood; width = 1px; edges = bottom; } }
      grain clustered { seed = 404; } tone painterly;
    }
  }
  component SwordBody {
    requires rig skeleton: ActorRig; requires surface skin: ActorSurface;
    bind bone root to skeleton.root; bind bone hand_r to skeleton.hand_r;
    geometry { bone root { cube plinth { at = (-2u, 0u, -2u); size = (4u, 2u, 4u); surface = skin.base; } } bone hand_r { cube blade { at = (-1u, -2u, -1u); size = (2u, 8u, 2u); surface = skin.blade; } } }
  }
  anchor muzzle_loot : br.LootSpawn { bone = hand_r; at = (0u, 6u, 0u); facing = north; tier = rare; table = "br:weapon_drop"; }
  cue swing : br.MeleeHitbox { clip = slash; at = 0.1s..0.35s; arc_deg = 120deg; damage = 32; }
  settings { density = 16; forward = north; profile = prop; } skeleton = ActorSkeleton; use model : SwordBody { skeleton = ActorRig; skin = bronze_blade; }
}`;
const OUTPOST_STRUCT = `ashfox 1
structure outpost {
  import "../module/br_rules.ashfox" as br;
  density = 2; seed = 77; size = (11b, 8b, 11b);
  palette { stone = stone_bricks; plank = oak_planks; timber = spruce_log(axis = y); door = oak_door(facing = south, half = lower, hinge = left, open = false); }
  floor ground {
    at = 0b; height = 5b;
    room br_bunker { from = (1b, 1b); size = (8b, 7b); kind = br_bunker; floor = plank; wall = stone; frame = timber; ceiling = plank; anchor vault_chest : br.LootSpawn { at = (3b, 1b, 3b); facing = south; tier = epic; table = "br:vault"; } volume shelter_zone : br.StormShelter { from = (0b, 0b, 0b); size = (8b, 4b, 7b); enclosure = enclosed; shield_ratio = 0.9; } }
    facade br_bunker.south { door { at = center; size = (1b, 2b); block = door; } }
    anchor entry_door : std.entry { at = (5b, 1b, 7b); facing = south; width = 1; room = br_bunker; }
  }
  zone courtyard_zone : std.courtyard { from = (1b, 0b, 8b); to = (9b, 4b, 10b); enclosure = semi_open; shape = rect; pool = "yard"; }
  target vault_chest { minecraft = "minecraft:trapped_chest[facing=south]"; }
}`;
const MEDKIT_SPRITE = `ashfox 1\nsprite medkit { import "../module/br_rules.ashfox" as br; export resource case_white : material { ramp { mode = auto; base = #f0f0f0; preset = cool; } } export resource cross_red : material { ramp { mode = auto; base = #cc2222; preset = vivid; } } profile = item; canvas = (128px, 128px); rect body { at = (24px, 24px); size = (80px, 80px); radius = 12px; material = case_white; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; axis = [(24px, 24px), (104px, 104px)]; } } badge cross { variant = cross; at = (64px, 64px); rx = 24px; ry = 24px; material = cross_red; shade { form = bevel; model = emboss; light = top_left; contrast = 2; axis = [(40px, 40px), (88px, 88px)]; } clip_to = body; } anchor pickup : br.LootSpawn { at = (64px, 64px); tier = rare; table = "br:meds"; } outputs { png; } }`;
const SLASH_SOUND = `ashfox 1\nsound slash_sfx { import "../module/br_rules.ashfox" as br; profile = impact; duration = 0.25s; seed = 42; space { preset = dry_close; mix = 15%; } voice whoosh : whoosh { velocity = lin(0: 0.4 -> 0.25: 2.0 -> 1: 0.25); thickness = 0.03; doppler = 0.5; sweep_pan = -0.4 -> 0.4; noise_tone = 0.7; filter : bandpass { cutoff = log(0: 8000hz -> 1: 600hz); q = 1.2; } gain { env = ad; attack = 5ms; peak = 0.9; curve = exp; } } seq main { start = 10ms; step hit { voice = whoosh; at = 0s; duration = 200ms; } } variants { base = 42; alternate = 43; } master { target = -12lufs; peak = -1.5db; limit = true; } meta hearing : br.AiHearing { target = slash_sfx; radius = 28.0; } outputs = [wav]; }`;

const brPkg = (
  name: string,
  root: string,
  entries: readonly { name: string; path: string }[],
  modules: readonly { subpath: string; path: string }[] = [],
  dependencies: readonly { name: string }[] = [],
) => ({
  name,
  root,
  manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies },
});
const makeBrWorkspace = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'br-cross-domain',
    packages: [
      brPkg(
        'shared_modules',
        'assets/module',
        [],
        [{ subpath: './br_rules', path: 'br_rules.ashfox' }],
      ),
      brPkg(
        'models',
        'assets/models',
        [{ name: 'sword_actor', path: 'sword_actor.ashfox' }],
        [],
        [{ name: 'shared_modules' }],
      ),
      brPkg('structures', 'assets/structures', [{ name: 'outpost', path: 'outpost.ashfox' }]),
      brPkg('sprites', 'assets/sprites', [{ name: 'medkit', path: 'medkit.ashfox' }]),
      brPkg('sounds', 'assets/sounds', [{ name: 'slash_sfx', path: 'slash_sfx.ashfox' }]),
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const toGlbBytes = (doc: unknown, bin: Uint8Array): Uint8Array => {
  const jsonBuf = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonPad = (jsonBuf.length + 3) & ~3,
    binPad = (bin.length + 3) & ~3;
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
const parseGlbJson = (bytes: Uint8Array) => {
  assert.equal(Buffer.from(bytes).subarray(0, 4).toString('utf8'), 'glTF');
  return JSON.parse(
    Buffer.from(bytes.subarray(20, 20 + Buffer.from(bytes).readUInt32LE(12))).toString('utf8'),
  ) as {
    nodes: { name?: string; mesh?: number; children?: number[]; translation?: number[] }[];
    meshes?: { primitives: unknown[] }[];
    extras?: { ashfox?: { hooks?: { anchors: unknown[]; cues: unknown[] } } };
  };
};
const countMeshDraws = (gltf: ReturnType<typeof parseGlbJson>): number =>
  (gltf.meshes ?? []).reduce((s, m) => s + m.primitives.length, 0);
type StructureDirectoryProduct = Extract<DirectoryProduct, { readonly kind: 'structure' }>;
const compileStructureProduct = (files: readonly DirectoryFile[]): StructureDirectoryProduct => {
  const ws = compileDirectoryWorkspace(makeBrWorkspace(), files);
  assert.ok(ws.ok, ws.ok ? '' : JSON.stringify(ws.diagnostics));
  const product = ws.products.find((p) => p.kind === 'structure');
  assert.ok(product?.kind === 'structure');
  return product;
};
const assertStructureLineage = async (
  files: readonly DirectoryFile[],
  product: StructureDirectoryProduct,
): Promise<void> => {
  const withEdit = (p: string) =>
    files.map((f) => (f.path === p ? { ...f, source: `${f.source}\n` } : f));
  assert.equal(
    compileStructureProduct(withEdit('assets/sprites/medkit.ashfox')).closureHash,
    product.closureHash,
  );
  assert.notEqual(
    compileStructureProduct(withEdit('assets/structures/outpost.ashfox')).closureHash,
    product.closureHash,
  );
  const bundle = await exportStructureGltfResolved(product.structure, 'outpost', {
    packageName: product.entry.packageName,
    entryName: product.entry.entryName,
    path: product.sourcePath,
    closureHash: product.closureHash,
  });
  const glb = bundle.files.find((f) => f.path === 'outpost.glb');
  assert.ok(glb?.kind === 'binary');
  assert.deepEqual(
    [
      bundle.lineage.closureHash,
      bundle.lineage.compilerFingerprint,
      bundle.lineage.buildKey,
      bundle.lineage.productHash,
      bundle.lineage.entryName,
    ],
    [
      product.closureHash,
      ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
      computeEntryBuildKey(product.closureHash),
      sha256ByteDigest(glb.data),
      'outpost',
    ],
  );
};

registerTest(
  (async () => {
    const files: DirectoryFile[] = [
      { path: 'assets/module/br_rules.ashfox', source: BR_RULES },
      { path: 'assets/models/sword_actor.ashfox', source: CHEST_MODEL },
      { path: 'assets/structures/outpost.ashfox', source: OUTPOST_STRUCT },
      { path: 'assets/sprites/medkit.ashfox', source: MEDKIT_SPRITE },
      { path: 'assets/sounds/slash_sfx.ashfox', source: SLASH_SOUND },
    ];
    const ws = compileDirectoryWorkspace(makeBrWorkspace(), files);
    assert.ok(ws.ok, ws.ok ? '' : JSON.stringify(ws.diagnostics));
    assert.equal(ws.products.length, 4);
    const modelProd = ws.products.find((p) => p.kind === 'model')!;
    const structProd = ws.products.find((p) => p.kind === 'structure')!;
    const spriteProd = ws.products.find((p) => p.kind === 'sprite')!;
    const soundProd = ws.products.find((p) => p.kind === 'sound')!;
    assert.deepEqual(
      [
        modelProd.hooks?.anchors[0]?.id,
        modelProd.hooks?.anchors[0]?.position,
        modelProd.hooks?.cues[0]?.id,
        spriteProd.hooks?.anchors[0]?.space,
        soundProd.hooks?.meta[0]?.props.radius,
      ],
      ['muzzle_loot', [4, 14, 0], 'swing', '2d', 28],
    );
    assert.deepEqual(
      [
        structProd.structure.grid.rooms[0]?.kind,
        structProd.structure.grid.sockets[0]?.schema,
        structProd.structure.hooks?.anchors.length,
        structProd.structure.hooks?.volumes[0]?.id,
        structProd.structure.hooks?.zones[0]?.id,
      ],
      ['br_bunker', 'std.entry', 2, 'shelter_zone', 'courtyard_zone'],
    );
    const decodedNbt = decodeStructureNbt(exportStructureNbt(structProd.structure));
    assert.ok(
      decodedNbt.palette.some((e) => e.Name === 'minecraft:trapped_chest') &&
        decodedNbt.palette.some((e) => e.Name === 'minecraft:jigsaw'),
    );

    const opened = openAssetProject({
      workspace: workspaceFixture(
        [
          {
            path: 'assets/models/sword_actor.ashfox',
            source: CHEST_MODEL.replace('  import "shared_modules/br_rules" as br;\n', ''),
          },
        ],
        {
          root: 'assets/models',
          packageName: 'models',
          entries: [{ name: 'sword_actor', path: 'sword_actor.ashfox' }],
          modules: [],
        },
      ),
      entry: { packageName: 'models', entryName: 'sword_actor' },
      identity: { id: 'sword_actor', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    const compiledGltf = buildGltf(
      validateExportTarget(
        opened.project.document,
        { target: 'glb', modelPath: 'sword_actor' },
        { profileId: 'gltf.2', errorMessage: 'bad' },
      ).validation.document,
    );
    const hookedDoc = appendHooksToGltfDocument(compiledGltf.document, modelProd.hooks!, {
      unitScale: 1 / 16,
    });
    const plainJson = parseGlbJson(toGlbBytes(compiledGltf.document, compiledGltf.binary));
    const hookedJson = parseGlbJson(toGlbBytes(hookedDoc, compiledGltf.binary));
    assert.equal(countMeshDraws(hookedJson), countMeshDraws(plainJson));
    assert.deepEqual(
      [
        hookedJson.extras?.ashfox?.hooks?.anchors.length,
        hookedJson.extras?.ashfox?.hooks?.cues.length,
      ],
      [1, 1],
    );
    const anchorIdx = hookedJson.nodes.findIndex((n) => n.name === 'anchor_muzzle_loot');
    assert.ok(anchorIdx >= 0 && hookedJson.nodes[anchorIdx]!.mesh === undefined);
    assert.deepEqual(hookedJson.nodes[anchorIdx]!.translation, [0, 6 / 16, 0]);
    assert.ok(hookedJson.nodes.find((n) => n.name === 'hand_r')?.children?.includes(anchorIdx));

    const noExt = {
      externalResourceFunction: async () => {
        throw new Error('GLB must be self-contained');
      },
    };
    const modelReport = await validator.validateBytes(
      toGlbBytes(hookedDoc, compiledGltf.binary),
      noExt,
    );
    assert.deepEqual([modelReport.issues.numErrors, modelReport.issues.numWarnings], [0, 0]);
    const structGlb = (
      await exportStructureGltfResolved(
        structProd.structure,
        'outpost',
        testStructureSource('outpost'),
      )
    ).files.find((f) => f.path === 'outpost.glb');
    assert.ok(structGlb?.kind === 'binary');
    const structGltf = parseGlbJson(structGlb.data);
    assert.ok(
      structGltf.nodes.some((n) => n.name === 'anchor_vault_chest') &&
        structGltf.extras?.ashfox?.hooks?.anchors.length === 2,
    );
    assert.equal((await validator.validateBytes(structGlb.data, noExt)).issues.numErrors, 0);
    await assertStructureLineage(files, structProd);

    const inlineBad = compileDirectoryWorkspace(
      makeBrWorkspace(),
      files.map((f) =>
        f.path === 'assets/sprites/medkit.ashfox'
          ? {
              ...f,
              source: f.source.replace(
                'anchor pickup',
                'schema LocalOnly : anchor { field tag : string; }\n  anchor pickup',
              ),
            }
          : f,
      ),
    );
    assert.ok(
      !inlineBad.ok &&
        inlineBad.diagnostics.some(
          (d) =>
            d.code === 'hooks.inline-schema-forbidden' ||
            d.message.includes('hooks.inline-schema-forbidden'),
        ),
    );

    const dupRes = compileDirectoryWorkspace(
      workspaceJson({
        name: 'dup-check',
        pkgName: 'dup',
        entries: [
          { name: 'a', path: 'structures/a.ashfox' },
          { name: 'b', path: 'structures/b.ashfox' },
        ],
      }),
      [
        {
          path: 'assets/structures/a.ashfox',
          source:
            'ashfox 1\nstructure a { size = (5b, 4b, 5b); palette { cobble = cobblestone; stone = stone_bricks; plank = oak_planks; } box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = cobble; } set { at = (1b, 1b, 1b); block = stone; } set { at = (2b, 1b, 1b); block = plank; } }',
        },
        {
          path: 'assets/structures/b.ashfox',
          source:
            'ashfox 1\nstructure b { size = (5b, 4b, 5b); palette { plank = oak_planks; cobble = cobblestone; stone = stone_bricks; } box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = cobble; } set { at = (1b, 1b, 1b); block = stone; } set { at = (2b, 1b, 1b); block = plank; } }',
        },
      ],
    );
    assert.ok(
      !dupRes.ok && dupRes.diagnostics.some((d) => d.code === 'modular.duplicate-boilerplate'),
    );
    assert.equal('SocketKind' in EngineCore, false);
    assert.equal('RoomKind' in EngineCore, false);
    const badDefRes = compileDirectoryWorkspace(
      makeBrWorkspace(),
      files.map((f) =>
        f.path === 'assets/module/br_rules.ashfox'
          ? {
              ...f,
              source: f.source.replace(
                'chance : float(0..1) = 0.65;',
                'chance : float(0..1) = "bad";',
              ),
            }
          : f,
      ),
    );
    assert.ok(!badDefRes.ok && badDefRes.diagnostics.some((d) => d.code.startsWith('hooks.')));
    assert.throws(
      () =>
        parseStructureSource(
          'ashfox 1\nstructure legacy { size = (5b, 5b, 5b); socket s { kind = entry; at = (0b, 0b, 0b); } }',
          'legacy.ashfox',
        ),
      /got socket/i,
    );
    console.log('ashfox Phase 2 cross-domain hooks & modularity tests ok');
  })(),
);
