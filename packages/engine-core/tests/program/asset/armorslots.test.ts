import assert from 'node:assert/strict';
import { rigPortrait } from '../../support/eyes';
import fs from 'node:fs';
import path from 'node:path';

import { compileDirectoryWorkspace } from '../../support/camera';
import {
  ARMOR_MIN_CLEARANCE_U,
  ARMOR_PIECE_META_SCHEMA_ID,
  ARMOR_RIG_SLOTS,
  BIPED_ARMOR_SLOTS,
  QUADRUPED_ARMOR_SLOTS,
  STD_ARMOR_PIECE_META_SCHEMA,
  getStdSchema,
  isArmorRigContract,
  isArmorSlotForRig,
  parseHooksSource,
  validateHooksUnit,
} from '../../../src/hooks';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const readStd = (rel: string): { path: string; source: string } => ({
  path: `library/std/${rel}`,
  source: fs.readFileSync(path.join(REPO_ROOT, 'packages/library/std', rel), 'utf8'),
});

const STD_FILES = [
  readStd('model/armor/slots.ashfox'),
  readStd('model/rig/biped.ashfox'),
  readStd('model/rig/quadruped.ashfox'),
];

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
  return compileDirectoryWorkspace(cfg, [
    ...STD_FILES,
    ...files.map((f) => ({ path: `assets/models/${f.path}`, source: f.source })),
  ]);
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
  assert.deepEqual(declared, canonical, `${rig} armor_* sockets drift from ARMOR_RIG_SLOTS.${rig}`);
  for (const [slotId] of canonical) assert.deepEqual(sockets.get(slotId)?.origin, [0, 0, 0]);
};
// 1. Closed SSOT contract table & schema verification.
assert.equal(ARMOR_MIN_CLEARANCE_U, 0.25);
assert.equal(Object.keys(BIPED_ARMOR_SLOTS).length, 14);
assert.equal(Object.keys(QUADRUPED_ARMOR_SLOTS).length, 9);
assert.deepEqual(Object.keys(ARMOR_RIG_SLOTS).sort(), ['BipedRig', 'QuadrupedRig']);
assert.equal(isArmorRigContract('BipedRig'), true);
assert.equal(isArmorRigContract('QuadrupedRig'), true);
assert.equal(isArmorRigContract('UnknownRig'), false);
assert.equal(isArmorSlotForRig('BipedRig', 'armor_chest'), true);
assert.equal(isArmorSlotForRig('BipedRig', 'armor_saddle'), false);
assert.equal(isArmorSlotForRig('QuadrupedRig', 'armor_saddle'), true);
assert.equal(isArmorSlotForRig('QuadrupedRig', 'armor_hand_l'), false);
assert.equal(getStdSchema(ARMOR_PIECE_META_SCHEMA_ID), STD_ARMOR_PIECE_META_SCHEMA);

const SURFACE_DEF = `
  surface contract PieceSurface { chart plate box { coverage = opaque; } material = opaque; }
  surface plate_skin: PieceSurface {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); }
      chart plate box { fill = steel; grain = soft; }
    }
  }
`;
// 2. BipedRig armor_* sockets match BIPED_ARMOR_SLOTS exactly (both directions) + 4 existing sockets.
const bipedHost = `ashfox 1
model biped_host {
  import "std/model/rig/biped" as biped;
  ${SURFACE_DEF}
  component Body {
    requires rig skeleton: biped.BipedRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube torso { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = biped.BipedSkeleton;
  ${rigPortrait(`biped.BipedRig`)}
  use Body as body { skeleton = biped.BipedRig; skin = plate_skin; }
}
`;
const bipedRes = compileWithStd('biped_host.ashfox', [
  { path: 'biped_host.ashfox', source: bipedHost },
]);
assert.equal(bipedRes.ok, true, JSON.stringify(bipedRes.ok ? [] : bipedRes.diagnostics));
const bipedSockets = new Map(
  (bipedRes.products[0]?.kind === 'model'
    ? (bipedRes.products[0].telemetry?.rigSockets ?? [])
    : []
  ).map((s) => [s.id, s]),
);
for (const existing of ['main_hand', 'off_hand', 'back_mount', 'head_mount']) {
  assert.ok(bipedSockets.has(existing), `BipedRig lost existing socket "${existing}"`);
}
assertArmorParity('BipedRig', bipedSockets, BIPED_ARMOR_SLOTS);
// 3. QuadrupedRig armor_* sockets match QUADRUPED_ARMOR_SLOTS exactly + existing saddle socket.
const quadHost = `ashfox 1
model quad_host {
  import "std/model/rig/quadruped" as quad;
  ${SURFACE_DEF}
  component Body {
    requires rig skeleton: quad.QuadrupedRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube torso { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = quad.QuadrupedSkeleton;
  ${rigPortrait(`quad.QuadrupedRig`)}
  use Body as body { skeleton = quad.QuadrupedRig; skin = plate_skin; }
}
`;
const quadRes = compileWithStd('quad_host.ashfox', [
  { path: 'quad_host.ashfox', source: quadHost },
]);
assert.equal(quadRes.ok, true, JSON.stringify(quadRes.ok ? [] : quadRes.diagnostics));
const quadSockets = new Map(
  (quadRes.products[0]?.kind === 'model'
    ? (quadRes.products[0].telemetry?.rigSockets ?? [])
    : []
  ).map((s) => [s.id, s]),
);
assert.ok(quadSockets.has('saddle'), 'QuadrupedRig lost existing socket "saddle"');
assertArmorParity('QuadrupedRig', quadSockets, QUADRUPED_ARMOR_SLOTS);
// 4. Standalone ArmorPieceRig models compile validly for both BipedRig and QuadrupedRig.
const standalonePiece = (rig: string, slot: string, clearance: string, extra = '') => `ashfox 1
model piece {
  import "std/model/armor/slots" as armor_slots;
  ${SURFACE_DEF}
  component Shell {
    requires rig skeleton: armor_slots.ArmorPieceRig;
    requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube shell { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  use Shell as shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; }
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
  export surface contract PlateSurface { chart plate box { coverage = opaque; } material = opaque; }
  export component PlatePiece {
    requires socket mount: armor_slots.ArmorSlot;
    requires surface skin: PlateSurface;
    bind socket mount to bone root { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
    geometry { bone root { cube shell { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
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
      chart plate box { fill = steel; grain = soft; }
    }
  }
  component Body {
    requires rig skeleton: r.${rigName};
    requires surface skin: plate.PlateSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube torso { origin = (-1u, -2u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = r.${skelName};
  ${rigPortrait(`r.${rigName}`)}
  use Body as body { skeleton = r.${rigName}; skin = skin; }
  use plate.PlatePiece as armor { skin = skin; }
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
    geometry { bone root { cube torso { origin = (-1u, -2u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  component LocalPlate {
    requires socket mount: armor_slots.ArmorSlot;
    requires surface skin: PieceSurface;
    bind socket mount to bone root { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
    geometry { bone root { cube shell { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = biped.BipedSkeleton;
  ${rigPortrait(`biped.BipedRig`)}
  use Body as body { skeleton = biped.BipedRig; skin = plate_skin; }
  use LocalPlate as chest_inst { skin = plate_skin; }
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
  export rig contract Guard {
    joint root { parent = none; role = root; channels = rotation; }
    socket ${slot}: armor.ArmorSlot {
      joint = root; capacity = one;
      frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    }
  }
  export skeleton GuardSkeleton implements Guard {
    bind root { parent_origin = (0u, 0u, 0u); }
  }
}`,
});

const first = guardModule('first', 'armor_chest');
const second = guardModule('second', 'armor_head');
for (const guards of [[first, second], [second, first], [first]]) {
  const imports = guards
    .map((g) => `import "./${g.path}" as ${g === first ? 'a' : 'b'};`)
    .join('\n');
  const refs = guards
    .map((g) => {
      const id = g === first ? 'a' : 'b';
      return `export skeleton Ref_${id} implements ${id}.Guard { bind root { parent_origin = (0u, 0u, 0u); } }`;
    })
    .join('\n');
  const host = equippedHost('biped', 'armor_chest')
    .replace(rigPortrait('r.BipedRig'), '')
    .replace('std/model/rig/biped', './first.ashfox')
    .replaceAll('BipedRig', 'Guard')
    .replace('BipedSkeleton', 'GuardSkeleton');
  const plate = armorModule('Guard', 'armor_chest').replace(
    'export surface',
    imports + refs + 'export surface',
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

  const source = standalonePiece('Guard', 'armor_chest', '0.25')
    .replace(SURFACE_DEF, 'import "./skin.ashfox" as s;')
    .replace('skin: PieceSurface', 'skin: s.PieceSurface')
    .replace('skin = plate_skin', 'skin = s.plate_skin');
  const skin = SURFACE_DEF.replaceAll('  surface ', '  export surface ');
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
);
assert.equal(hooksInvalid.ok, false);
assert.ok(hooksInvalid.diagnostics.some((d) => d.code === 'armor.unsupported-slot'));
assert.ok(hooksInvalid.diagnostics.some((d) => d.code === 'armor.clearance-violation'));

console.log('armorcontracts: all canonical slot contract & fail-closed compiler checks passed');
