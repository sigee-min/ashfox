import assert from 'node:assert/strict';
import {
  ARMOR_MIN_CLEARANCE_U,
  ARMOR_PIECE_META_SCHEMA_ID,
  STD_ARMOR_PIECE_META_SCHEMA,
  getStdSchema,
  parseHooksSource,
  validateHooksUnit,
} from '../../../src/hooks';
import {
  armorJoints,
  bipedSource,
  compileActors,
  quadrupedSource,
  rigImport,
} from '../../support/actors';
import { compileDirectoryWorkspace } from '../../support/camera';
import { rigPortrait } from '../../support/eyes';
import { loadStdLibsCached } from '../../support/stdlibs';
import { workspaceJson } from './fixture';

const bipedSlots = armorJoints('biped'),
  quadSlots = armorJoints('quadruped');

const compileWithStd = (entry: string, files: readonly { path: string; source: string }[]) => {
  const entryName =
    files.find((f) => f.path === entry)?.source.match(/\bmodel\s+(\S+)/u)?.[1] ?? 'armor_test';
  return compileDirectoryWorkspace(
    workspaceJson({
      name: 'armor_test',
      pkgName: 'armor_test',
      root: 'assets/models',
      entries: [{ name: entryName, path: entry }],
      modules: files
        .filter((f) => f.path !== entry)
        .map((f) => ({ path: f.path, subpath: `./${f.path.replace(/\.ashfox$/u, '')}` })),
    }),
    files.map((f) => ({ path: `assets/models/${f.path}`, source: f.source })),
    loadStdLibsCached(),
  );
};
const diagCodes = (res: ReturnType<typeof compileWithStd>): string[] =>
  res.ok ? [] : res.diagnostics.map((d) => d.code);

// 1. Std fixture inventory, schema & bidirectional rig socket parity.
assert.ok(
  ARMOR_MIN_CLEARANCE_U === 0.25 &&
    Object.keys(bipedSlots).length === 14 &&
    Object.keys(quadSlots).length === 9,
);
assert.ok(
  'armor_chest' in bipedSlots &&
    !('armor_saddle' in bipedSlots) &&
    'armor_saddle' in quadSlots &&
    !('armor_hand_l' in quadSlots),
);
assert.equal(getStdSchema(ARMOR_PIECE_META_SCHEMA_ID), STD_ARMOR_PIECE_META_SCHEMA);

const [biped, quad] = compileActors({
  biped_host: bipedSource('BipedSkeleton', 'biped_host'),
  quad_host: quadrupedSource('quad_host', 'quadruped', 'CanineBody'),
});
assert.deepEqual(
  [biped!.telemetry?.rigContract, quad!.telemetry?.rigContract],
  ['BipedRig', 'QuadrupedRig'],
);
const bipedSockets = new Map(biped!.telemetry!.rigSockets!.map((s) => [s.id, s]));
const quadSockets = new Map(quad!.telemetry!.rigSockets!.map((s) => [s.id, s]));
for (const existing of ['main_hand', 'off_hand', 'back_mount', 'head_mount'])
  assert.ok(bipedSockets.has(existing));
assert.ok(quadSockets.has('saddle'));
for (const [rig, sockets, table] of [
  ['BipedRig', bipedSockets, bipedSlots],
  ['QuadrupedRig', quadSockets, quadSlots],
] as const) {
  const declared = [...sockets.values()]
    .filter((s) => s.id.startsWith('armor_'))
    .map((s) => [s.id, s.jointId] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const canonical = Object.entries(table).sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(declared, canonical, rig);
  for (const [slotId] of canonical) assert.deepEqual(sockets.get(slotId)?.origin, [0, 0, 0]);
}

// 2. Standalone ArmorPieceRig models + fail-closed slot & clearance diagnostics.
const SURFACE_DEF =
  'resource PieceSurface : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; } surface plate_skin: PieceSurface { material = opaque; texture atlas { density = 2; background = bg; background_alpha = 255; palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); } chart plate { layout = box; fill = steel; grain = soft; } } }';
const standalonePiece = (rig: string, slot: string, clearance: string, extra = '') =>
  `ashfox 1\nmodel piece { import "std/model/armor/slots" as armor_slots; ${rigImport(rig)} ${SURFACE_DEF} component Shell { requires rig skeleton: armor_slots.ArmorPieceRig; requires surface skin: PieceSurface; bind bone root to skeleton.root; geometry { bone root { cube shell { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } } } settings { density = 16; forward = north; profile = prop; } skeleton = armor_slots.ArmorPieceSkeleton; use shell : Shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; } meta armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; ${extra} } }`;

for (const src of [
  standalonePiece('BipedRig', 'armor_chest', '0.5', 'set_id = "knight_plate";'),
  standalonePiece('QuadrupedRig', 'armor_saddle', '0.25u'),
]) {
  const r = compileWithStd('piece.ashfox', [{ path: 'piece.ashfox', source: src }]);
  assert.equal(r.ok, true, JSON.stringify(r.ok ? [] : r.diagnostics));
}
for (const [rig, slot] of [
  ['BipedRig', 'armor_saddle'],
  ['QuadrupedRig', 'armor_hand_l'],
  ['BipedRig', 'armor_unknown'],
  ['UnknownRig', 'armor_chest'],
] as const) {
  assert.ok(
    diagCodes(
      compileWithStd('piece.ashfox', [
        { path: 'piece.ashfox', source: standalonePiece(rig, slot, '0.5') },
      ]),
    ).includes('armor.unsupported-slot'),
  );
}
for (const clearance of ['0.24', '0', '-0.1']) {
  assert.ok(
    diagCodes(
      compileWithStd('piece.ashfox', [
        { path: 'piece.ashfox', source: standalonePiece('BipedRig', 'armor_chest', clearance) },
      ]),
    ).includes('armor.clearance-violation'),
  );
}

// 3. Compile-time connect: valid attachment, unsupported slot, rig mismatch & local component parity.
const armorModule = (rig: string, slot: string, clearance = '0.5') =>
  `ashfox 1\nmodule plate_piece { import "std/model/armor/slots" as armor_slots; export resource PlateSurface : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; } export component PlatePiece { requires socket mount: armor_slots.ArmorSlot; requires surface skin: PlateSurface; bind socket mount to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } geometry { bone root { cube shell { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } } } meta piece_armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; } }`;
const equippedHost = (rigModule: 'biped' | 'quadruped', connectSlot: string) => {
  const rigName = rigModule === 'biped' ? 'BipedRig' : 'QuadrupedRig';
  const skelName = rigModule === 'biped' ? 'BipedSkeleton' : 'QuadrupedSkeleton';
  return `ashfox 1\nmodel equipped { import "std/model/rig/${rigModule}" as r; import "./plate_piece.ashfox" as plate; surface skin: plate.PlateSurface { material = opaque; texture atlas { density = 2; background = bg; background_alpha = 255; palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); } chart plate { layout = box; fill = steel; grain = soft; } } } component Body { requires rig skeleton: r.${rigName}; requires surface skin: plate.PlateSurface; bind bone root to skeleton.root; geometry { bone root { cube torso { at = (-1u, -2u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } } } settings { density = 16; forward = north; profile = prop; } skeleton = r.${skelName}; ${rigPortrait(`r.${rigName}`)} use body : Body { skeleton = r.${rigName}; skin = skin; } use armor : plate.PlatePiece { skin = skin; } connect skeleton.${connectSlot} -> armor.mount; }`;
};

for (const [hostMod, pieceRig, pieceSlot, connectSlot, expectCode] of [
  ['biped', 'BipedRig', 'armor_chest', 'armor_chest', null],
  ['quadruped', 'QuadrupedRig', 'armor_saddle', 'armor_saddle', null],
  ['biped', 'BipedRig', 'armor_chest', 'armor_saddle', 'armor.unsupported-slot'],
  ['quadruped', 'QuadrupedRig', 'armor_chest', 'armor_hand_l', 'armor.unsupported-slot'],
  ['biped', 'QuadrupedRig', 'armor_chest', 'armor_chest', 'armor.rig-mismatch'],
  ['quadruped', 'BipedRig', 'armor_chest', 'armor_chest', 'armor.rig-mismatch'],
  ['biped', 'BipedRig', 'armor_chest', 'armor_head', 'armor.unsupported-slot'],
  ['quadruped', 'QuadrupedRig', 'armor_saddle', 'armor_chest', 'armor.unsupported-slot'],
] as const) {
  const res = compileWithStd('equipped.ashfox', [
    { path: 'plate_piece.ashfox', source: armorModule(pieceRig, pieceSlot) },
    { path: 'equipped.ashfox', source: equippedHost(hostMod, connectSlot) },
  ]);
  if (expectCode === null)
    assert.equal(res.ok, true, JSON.stringify(res.ok ? [] : res.diagnostics));
  else assert.ok(!res.ok && diagCodes(res).includes(expectCode), expectCode);
}

const localInstanceHost = (
  metaRig: string,
  metaSlot: string,
  connectSlot: string,
  target = 'target = chest_inst; ',
) =>
  `ashfox 1\nmodel local_equipped { import "std/model/rig/biped" as biped; import "std/model/armor/slots" as armor_slots; ${SURFACE_DEF} component Body { requires rig skeleton: biped.BipedRig; requires surface skin: PieceSurface; bind bone root to skeleton.root; geometry { bone root { cube torso { at = (-1u, -2u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } } } component LocalPlate { requires socket mount: armor_slots.ArmorSlot; requires surface skin: PieceSurface; bind socket mount to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } geometry { bone root { cube shell { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } } } settings { density = 16; forward = north; profile = prop; } skeleton = biped.BipedSkeleton; ${rigPortrait('biped.BipedRig')} use body : Body { skeleton = biped.BipedRig; skin = plate_skin; } use chest_inst : LocalPlate { skin = plate_skin; } connect skeleton.${connectSlot} -> chest_inst.mount; meta inst_armor : std.ArmorPieceMeta { ${target}rig = "${metaRig}"; slot = "${metaSlot}"; clearance_u = 0.5; } }`;

for (const [mRig, mSlot, cSlot, target, expectCode] of [
  ['BipedRig', 'armor_chest', 'armor_chest', 'target = chest_inst; ', null],
  ['QuadrupedRig', 'armor_chest', 'armor_chest', 'target = chest_inst; ', 'armor.rig-mismatch'],
  ['BipedRig', 'armor_chest', 'armor_head', 'target = chest_inst; ', 'armor.unsupported-slot'],
  ['BipedRig', 'armor_chest', 'armor_head', '', 'armor.unsupported-slot'],
] as const) {
  const r = compileWithStd('local_equipped.ashfox', [
    { path: 'local_equipped.ashfox', source: localInstanceHost(mRig, mSlot, cSlot, target) },
  ]);
  if (expectCode === null) assert.equal(r.ok, true);
  else assert.ok(!r.ok && diagCodes(r).includes(expectCode));
}

// 4. Two nominal Guard contracts with disjoint sockets & standalone hook schema validation.
const guardModule = (name: string, slot: string) => ({
  path: `${name}.ashfox`,
  source: `ashfox 1\nmodule ${name} { import "std/model/armor/slots" as armor; export resource Guard : rig_contract { joint root { parent = none; role = root; channels = rotation; } socket ${slot}: armor.ArmorSlot { joint = root; capacity = one; frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } } export skeleton GuardSkeleton : Guard { bind root { parent_origin = (0u, 0u, 0u); } } }`,
});
const first = guardModule('first', 'lapel'),
  second = guardModule('second', 'armor_head');
for (const guards of [[first, second], [second, first], [first]]) {
  const imports = guards
    .map((g) => `import "./${g.path}" as ${g === first ? 'a' : 'b'};`)
    .join('\n');
  const refs = guards
    .map((g) => {
      const id = g === first ? 'a' : 'b';
      return `export skeleton Ref_${id} : ${id}.Guard { bind root { parent_origin = (0u, 0u, 0u); } }`;
    })
    .join('\n');
  const host = equippedHost('biped', 'lapel')
    .replace(rigPortrait('r.BipedRig'), '')
    .replace('std/model/rig/biped', './first.ashfox')
    .replaceAll('BipedRig', 'Guard')
    .replace('BipedSkeleton', 'GuardSkeleton');
  const plate = armorModule('Guard', 'lapel').replace(
    'export resource',
    `${imports}${refs}export resource`,
  );
  const equip = (src: string) =>
    compileWithStd('equipped.ashfox', [
      ...guards,
      { path: 'plate_piece.ashfox', source: plate },
      { path: 'equipped.ashfox', source: src },
    ]);
  assert.equal(equip(host).ok, true);
  assert.deepEqual(
    diagCodes(
      equip(
        host.replace(
          'connect skeleton.',
          'meta bad : std.ArmorPieceMeta { rig = "Guard"; slot = "armor_head"; clearance_u = 0.5; } connect skeleton.',
        ),
      ),
    ),
    ['armor.unsupported-slot'],
  );
  const skin = SURFACE_DEF.replace('resource ', 'export resource ').replace(
    'surface ',
    'export surface ',
  );
  const res = compileWithStd('piece.ashfox', [
    ...guards,
    {
      path: 'piece.ashfox',
      source: standalonePiece('Guard', 'lapel', '0.25')
        .replace(SURFACE_DEF, 'import "./skin.ashfox" as s;')
        .replace('skin: PieceSurface', 'skin: s.PieceSurface')
        .replace('skin = plate_skin', 'skin = s.plate_skin'),
    },
    { path: 'skin.ashfox', source: `ashfox 1\nmodule skin { ${imports} ${refs} ${skin} }` },
  ]);
  assert.equal(res.ok, guards.length === 1);
  if (!res.ok)
    assert.ok(
      res.diagnostics.some(
        (d) => d.code === 'armor.unsupported-slot' && /ambiguous/.test(d.message),
      ),
    );
}

const hooksClosed = validateHooksUnit(
  parseHooksSource(
    'ashfox 1\nmodel armor_piece { meta armor : std.ArmorPieceMeta { rig = "BipedRig"; slot = "armor_chest"; clearance_u = 0.5; unknown_key = 1; } }',
    'armor_piece.ashfox',
  ).unit,
);
assert.ok(
  !hooksClosed.ok && hooksClosed.diagnostics.some((d) => d.code === 'hooks.unknown-property'),
);
const hooksInvalid = validateHooksUnit(
  parseHooksSource(
    'ashfox 1\nmodel armor_piece { meta armor : std.ArmorPieceMeta { rig = "BipedRig"; slot = "armor_saddle"; clearance_u = 0.1; } }',
    'armor_piece.ashfox',
  ).unit,
  { armorSlots: new Map([['BipedRig', new Set(bipedSockets.keys())]]) },
);
assert.ok(
  !hooksInvalid.ok &&
    hooksInvalid.diagnostics.some((d) => d.code === 'armor.unsupported-slot') &&
    hooksInvalid.diagnostics.some((d) => d.code === 'armor.clearance-violation'),
);
console.log('armorcontracts: all canonical slot contract & fail-closed compiler checks passed');
