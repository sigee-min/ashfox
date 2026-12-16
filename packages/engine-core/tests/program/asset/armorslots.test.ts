import {
  rigImport,
  armorJoints,
  compileActors,
  bipedSource,
  quadrupedSource,
} from '../../support/actors';
import assert from 'node:assert/strict';
import { rigPortrait } from '../../support/eyes';

import { compileDirectoryWorkspace } from '../../support/camera';
import {
  ARMOR_MIN_CLEARANCE_U,
  ARMOR_PIECE_META_SCHEMA_ID,
  STD_ARMOR_PIECE_META_SCHEMA,
  getStdSchema,
  parseHooksSource,
  validateHooksUnit,
} from '../../../src/hooks';

import { loadStdLibsCached } from '../../support/stdlibs';

const bipedSlots = armorJoints('biped'),
  quadSlots = armorJoints('quadruped');

const compileWithStd = (entry: string, files: readonly { path: string; source: string }[]) => {
  const entryFile = files.find((f) => f.path === entry);
  const entryName = entryFile?.source.match(/\bmodel\s+(\S+)/u)?.[1] ?? 'armor_test';
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'armor_test',
    packages: [
      {
        name: 'armor_test',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path: entry }],
          modules: files
            .filter((f) => f.path !== entry)
            .map((f) => ({ path: f.path, subpath: `./${f.path.replace(/\.ashfox$/u, '')}` })),
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  return compileDirectoryWorkspace(
    cfg,
    [...files.map((f) => ({ path: `assets/models/${f.path}`, source: f.source }))],
    loadStdLibsCached(),
  );
};

const diagCodes = (res: ReturnType<typeof compileWithStd>): string[] =>
  res.ok ? [] : res.diagnostics.map((d) => d.code);

type RigSocket = {
  readonly id: string;
  readonly jointId: string;
  readonly origin: readonly number[];
};

/** Exact bidirectional parity: the rig's `armor_*` sockets equal the canonical slot table. */
const assertArmorParity = (
  rig: string,
  sockets: ReadonlyMap<string, RigSocket>,
  table: Readonly<Record<string, string>>,
): void => {
  const declared = [...sockets.values()]
    .filter((sock) => sock.id.startsWith('armor_'))
    .map((sock) => [sock.id, sock.jointId] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const canonical = Object.entries(table).sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(
    declared,
    canonical,
    `${rig} compiled armor sockets differ from their declarations`,
  );
  for (const [slotId] of canonical) assert.deepEqual(sockets.get(slotId)?.origin, [0, 0, 0]);
};
// 1. Std fixture inventory and schema verification.
assert.equal(ARMOR_MIN_CLEARANCE_U, 0.25);
assert.equal(Object.keys(bipedSlots).length, 14);
assert.equal(Object.keys(quadSlots).length, 9);

assert.ok('armor_chest' in bipedSlots);
assert.ok(!('armor_saddle' in bipedSlots));
assert.ok('armor_saddle' in quadSlots);
assert.ok(!('armor_hand_l' in quadSlots));
assert.equal(getStdSchema(ARMOR_PIECE_META_SCHEMA_ID), STD_ARMOR_PIECE_META_SCHEMA);

const SURFACE_DEF = `
  resource PieceSurface : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
  surface plate_skin: PieceSurface {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); }
      chart plate { layout = box; fill = steel; grain = soft; }
    }
  }
`;
// 2. BipedRig armor_* sockets match bipedSlots exactly (both directions) + 4 existing sockets.
const [biped, quad] = compileActors({
  biped_host: bipedSource('BipedSkeleton', 'biped_host'),
  quad_host: quadrupedSource('quad_host', 'quadruped', 'CanineBody'),
});
assert.deepEqual(
  [biped!.telemetry?.rigContract, quad!.telemetry?.rigContract],
  ['BipedRig', 'QuadrupedRig'],
);
const bipedSockets = new Map(biped!.telemetry!.rigSockets!.map((s) => [s.id, s]));
for (const existing of ['main_hand', 'off_hand', 'back_mount', 'head_mount']) {
  assert.ok(bipedSockets.has(existing), `BipedRig lost existing socket "${existing}"`);
}
assertArmorParity('BipedRig', bipedSockets, bipedSlots);
// 3. QuadrupedRig armor_* sockets match quadSlots exactly + existing saddle socket.
const quadSockets = new Map(quad!.telemetry!.rigSockets!.map((s) => [s.id, s]));
assert.ok(quadSockets.has('saddle'), 'QuadrupedRig lost existing socket "saddle"');
assertArmorParity('QuadrupedRig', quadSockets, quadSlots);
// 4. Standalone ArmorPieceRig models compile validly for both BipedRig and QuadrupedRig.
const standalonePiece = (rig: string, slot: string, clearance: string, extra = '') => `ashfox 1
model piece {
  import "std/model/armor/slots" as armor_slots;
  ${rigImport(rig)}
  ${SURFACE_DEF}
  component Shell {
    requires rig skeleton: armor_slots.ArmorPieceRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube shell { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  use shell : Shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; }
  meta armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; ${extra} }
}
`;

const validBipedPiece = compileWithStd('piece.ashfox', [
  {
    path: 'piece.ashfox',
    source: standalonePiece('BipedRig', 'armor_chest', '0.5', 'set_id = "knight_plate";'),
  },
]);
assert.equal(
  validBipedPiece.ok,
  true,
  JSON.stringify(validBipedPiece.ok ? [] : validBipedPiece.diagnostics),
);
const validQuadPiece = compileWithStd('piece.ashfox', [
  { path: 'piece.ashfox', source: standalonePiece('QuadrupedRig', 'armor_saddle', '0.25u') },
]);
assert.equal(
  validQuadPiece.ok,
  true,
  JSON.stringify(validQuadPiece.ok ? [] : validQuadPiece.diagnostics),
);
// 5. Fail-closed diagnostics on ArmorPieceMeta: unsupported slot & clearance violation.
for (const [rig, slot] of [
  ['BipedRig', 'armor_saddle'],
  ['QuadrupedRig', 'armor_hand_l'],
  ['BipedRig', 'armor_unknown'],
  ['UnknownRig', 'armor_chest'],
] as const) {
  const badSlot = compileWithStd('piece.ashfox', [
    { path: 'piece.ashfox', source: standalonePiece(rig, slot, '0.5') },
  ]);
  assert.equal(badSlot.ok, false, `Expected failure for ${rig}.${slot}`);
  assert.ok(
    diagCodes(badSlot).includes('armor.unsupported-slot'),
    `Expected armor.unsupported-slot for ${rig}.${slot}, got ${diagCodes(badSlot).join(', ')}`,
  );
}

for (const clearance of ['0.24', '0', '-0.1']) {
  const badClearance = compileWithStd('piece.ashfox', [
    { path: 'piece.ashfox', source: standalonePiece('BipedRig', 'armor_chest', clearance) },
  ]);
  assert.equal(badClearance.ok, false, `Expected failure for clearance_u=${clearance}`);
  assert.ok(
    diagCodes(badClearance).includes('armor.clearance-violation'),
    `Expected armor.clearance-violation for clearance_u=${clearance}, got ${diagCodes(badClearance).join(', ')}`,
  );
}
// 6. Compile-time connect: valid attachment, unsupported slot, and rig mismatch (K = 2 rigs).
const armorModule = (rig: string, slot: string, clearance = '0.5') => `ashfox 1
module plate_piece {
  import "std/model/armor/slots" as armor_slots;
  export resource PlateSurface : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
  export component PlatePiece {
    requires socket mount: armor_slots.ArmorSlot;
    requires surface skin: PlateSurface;
    bind socket mount to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
    geometry { bone root { cube shell { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  meta piece_armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; }
}
`;

const equippedHost = (rigModule: 'biped' | 'quadruped', connectSlot: string) => {
  const rigName = rigModule === 'biped' ? 'BipedRig' : 'QuadrupedRig';
  const skelName = rigModule === 'biped' ? 'BipedSkeleton' : 'QuadrupedSkeleton';
  return `ashfox 1
model equipped {
  import "std/model/rig/${rigModule}" as r;
  import "./plate_piece.ashfox" as plate;
  surface skin: plate.PlateSurface {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); }
      chart plate { layout = box; fill = steel; grain = soft; }
    }
  }
  component Body {
    requires rig skeleton: r.${rigName};
    requires surface skin: plate.PlateSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube torso { at = (-1u, -2u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = r.${skelName};
  ${rigPortrait(`r.${rigName}`)}
  use body : Body { skeleton = r.${rigName}; skin = skin; }
  use armor : plate.PlatePiece { skin = skin; }
  connect skeleton.${connectSlot} -> armor.mount;
}
`;
};

for (const [module, rig, slot, invalid] of [
  ['biped', 'BipedRig', 'armor_chest', 'armor_saddle'],
  ['quadruped', 'QuadrupedRig', 'armor_saddle', 'armor_hand_l'],
] as const) {
  const equip = (socket: string, pieceSlot: string) =>
    compileWithStd('equipped.ashfox', [
      { path: 'plate_piece.ashfox', source: armorModule(rig, pieceSlot) },
      { path: 'equipped.ashfox', source: equippedHost(module, socket) },
    ]);
  const valid = equip(slot, slot);
  assert.equal(valid.ok, true, JSON.stringify(valid.ok ? [] : valid.diagnostics));
  assert.ok(diagCodes(equip(invalid, 'armor_chest')).includes('armor.unsupported-slot'));
}
// Rig mismatch in compile-time connect (QuadrupedRig piece on BipedRig host & vice versa).
const mismatchQuadOnBiped = compileWithStd('equipped.ashfox', [
  { path: 'plate_piece.ashfox', source: armorModule('QuadrupedRig', 'armor_chest') },
  { path: 'equipped.ashfox', source: equippedHost('biped', 'armor_chest') },
]);
assert.equal(mismatchQuadOnBiped.ok, false);
assert.ok(diagCodes(mismatchQuadOnBiped).includes('armor.rig-mismatch'));

const mismatchBipedOnQuad = compileWithStd('equipped.ashfox', [
  { path: 'plate_piece.ashfox', source: armorModule('BipedRig', 'armor_chest') },
  { path: 'equipped.ashfox', source: equippedHost('quadruped', 'armor_chest') },
]);
assert.equal(mismatchBipedOnQuad.ok, false);
assert.ok(diagCodes(mismatchBipedOnQuad).includes('armor.rig-mismatch'));
// Same-rig, wrong-slot connection (armor_chest piece connected to skeleton.armor_head).
const wrongSlotSameRigBiped = compileWithStd('equipped.ashfox', [
  { path: 'plate_piece.ashfox', source: armorModule('BipedRig', 'armor_chest') },
  { path: 'equipped.ashfox', source: equippedHost('biped', 'armor_head') },
]);
assert.equal(wrongSlotSameRigBiped.ok, false);
assert.ok(diagCodes(wrongSlotSameRigBiped).includes('armor.unsupported-slot'));

const wrongSlotSameRigQuad = compileWithStd('equipped.ashfox', [
  { path: 'plate_piece.ashfox', source: armorModule('QuadrupedRig', 'armor_saddle') },
  { path: 'equipped.ashfox', source: equippedHost('quadruped', 'armor_chest') },
]);
assert.equal(wrongSlotSameRigQuad.ok, false);
assert.ok(diagCodes(wrongSlotSameRigQuad).includes('armor.unsupported-slot'));
// Same-file local component with instance-targeted ArmorPieceMeta enforces rig and slot parity.
const localInstanceHost = (metaRig: string, metaSlot: string, connectSlot: string) => `ashfox 1
model local_equipped {
  import "std/model/rig/biped" as biped;
  import "std/model/armor/slots" as armor_slots;
  ${SURFACE_DEF}
  component Body {
    requires rig skeleton: biped.BipedRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube torso { at = (-1u, -2u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  component LocalPlate {
    requires socket mount: armor_slots.ArmorSlot;
    requires surface skin: PieceSurface;
    bind socket mount to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
    geometry { bone root { cube shell { at = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = biped.BipedSkeleton;
  ${rigPortrait(`biped.BipedRig`)}
  use body : Body { skeleton = biped.BipedRig; skin = plate_skin; }
  use chest_inst : LocalPlate { skin = plate_skin; }
  connect skeleton.${connectSlot} -> chest_inst.mount;
  meta inst_armor : std.ArmorPieceMeta { target = chest_inst; rig = "${metaRig}"; slot = "${metaSlot}"; clearance_u = 0.5; }
}
`;

const localValid = compileWithStd('local_equipped.ashfox', [
  {
    path: 'local_equipped.ashfox',
    source: localInstanceHost('BipedRig', 'armor_chest', 'armor_chest'),
  },
]);
assert.equal(localValid.ok, true, JSON.stringify(localValid.ok ? [] : localValid.diagnostics));

const localRigMismatch = compileWithStd('local_equipped.ashfox', [
  {
    path: 'local_equipped.ashfox',
    source: localInstanceHost('QuadrupedRig', 'armor_chest', 'armor_chest'),
  },
]);
assert.equal(localRigMismatch.ok, false);
assert.ok(diagCodes(localRigMismatch).includes('armor.rig-mismatch'));

const localSlotMismatch = compileWithStd('local_equipped.ashfox', [
  {
    path: 'local_equipped.ashfox',
    source: localInstanceHost('BipedRig', 'armor_chest', 'armor_head'),
  },
]);
assert.equal(localSlotMismatch.ok, false);
assert.ok(diagCodes(localSlotMismatch).includes('armor.unsupported-slot'));
// Same-file local component with untargeted root ArmorPieceMeta enforces slot parity on connect.
const localUntargetedWrongSlot = localInstanceHost('BipedRig', 'armor_chest', 'armor_head').replace(
  'target = chest_inst; ',
  '',
);
const localUntargetedRes = compileWithStd('local_equipped.ashfox', [
  { path: 'local_equipped.ashfox', source: localUntargetedWrongSlot },
]);
assert.equal(localUntargetedRes.ok, false);
assert.ok(diagCodes(localUntargetedRes).includes('armor.unsupported-slot'));
// Two nominal Guard contracts with disjoint sockets, in both module orders.
const guardModule = (name: string, slot: string) => ({
  path: `${name}.ashfox`,
  source: `ashfox 1
module ${name} {
  import "std/model/armor/slots" as armor;
  export resource Guard : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    socket ${slot}: armor.ArmorSlot {
      joint = root; capacity = one;
      frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    }
  }
  export skeleton GuardSkeleton : Guard {
    bind root { parent_origin = (0u, 0u, 0u); }
  }
}`,
});

const first = guardModule('first', 'lapel');
const second = guardModule('second', 'armor_head');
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
    imports + refs + 'export resource',
  );
  const equip = (source: string) =>
    compileWithStd('equipped.ashfox', [
      ...guards,
      { path: 'plate_piece.ashfox', source: plate },
      { path: 'equipped.ashfox', source },
    ]);
  const equipped = equip(host);
  assert.equal(equipped.ok, true, JSON.stringify(equipped.ok ? [] : equipped.diagnostics));

  const badHost = host.replace(
    'connect skeleton.',
    'meta bad : std.ArmorPieceMeta { rig = "Guard"; slot = "armor_head"; clearance_u = 0.5; } connect skeleton.',
  );
  const rejected = equip(badHost);
  assert.deepEqual(diagCodes(rejected), ['armor.unsupported-slot']);

  const source = standalonePiece('Guard', 'lapel', '0.25')
    .replace(SURFACE_DEF, 'import "./skin.ashfox" as s;')
    .replace('skin: PieceSurface', 'skin: s.PieceSurface')
    .replace('skin = plate_skin', 'skin = s.plate_skin');
  const skin = SURFACE_DEF.replace('  resource ', '  export resource ').replaceAll(
    '  surface ',
    '  export surface ',
  );
  const result = compileWithStd('piece.ashfox', [
    ...guards,
    { path: 'piece.ashfox', source },
    {
      path: 'skin.ashfox',
      source: `ashfox 1\nmodule skin { ${imports} ${refs} ${skin} }`,
    },
  ]);
  assert.equal(result.ok, guards.length === 1, JSON.stringify(result.ok ? [] : result.diagnostics));
  if (!result.ok)
    assert.ok(
      result.diagnostics.some(
        (d) => d.code === 'armor.unsupported-slot' && /ambiguous/.test(d.message),
      ),
    );
}
// 7. Standalone hooks unit validation enforces closed schema + armor rules.
const hooksClosed = validateHooksUnit(
  parseHooksSource(
    `ashfox 1
    model armor_piece {
      meta armor : std.ArmorPieceMeta { rig = "BipedRig"; slot = "armor_chest"; clearance_u = 0.5; unknown_key = 1; }
    }`,
    'armor_piece.ashfox',
  ).unit,
);
assert.equal(hooksClosed.ok, false);
assert.ok(hooksClosed.diagnostics.some((d) => d.code === 'hooks.unknown-property'));

const hooksInvalid = validateHooksUnit(
  parseHooksSource(
    `ashfox 1
    model armor_piece {
      meta armor : std.ArmorPieceMeta { rig = "BipedRig"; slot = "armor_saddle"; clearance_u = 0.1; }
    }`,
    'armor_piece.ashfox',
  ).unit,
  { armorSlots: new Map([['BipedRig', new Set(bipedSockets.keys())]]) },
);
assert.equal(hooksInvalid.ok, false);
assert.ok(hooksInvalid.diagnostics.some((d) => d.code === 'armor.unsupported-slot'));
assert.ok(hooksInvalid.diagnostics.some((d) => d.code === 'armor.clearance-violation'));

console.log('armorcontracts: all canonical slot contract & fail-closed compiler checks passed');
