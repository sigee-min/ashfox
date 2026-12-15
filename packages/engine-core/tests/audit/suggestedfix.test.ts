import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  evaluateStructureQuality,
  virtualLibrarySpecifierFromPath,
  type AuditFinding,
  type AuditSuggestedFix,
  type StructureGrid,
  type StructureProduct,
} from '../../src';
type StructureBakedMesh = StructureProduct['bakedMesh'];
type StructureLightingField = StructureProduct['lighting'];
const repoRoot = path.resolve(__dirname, '../../../..');
const loadStdLibs = (
  dir = path.join(repoRoot, 'packages/library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};
const virtualLibs = loadStdLibs();
const compileModel = (source: string, displace = false) => {
  const cfg =
    '{"format":"ashfox-workspace","version":1,"name":"suggested-fix-test","packages":[{"name":"suggested-fix-test","root":"assets/models","manifest":{"format":"ashfox-package","version":1,"dependencies":[],"entries":[{"name":"main","path":"main.ashfox"}],"modules":[]}}],"include":["assets/**/*.ashfox"],"ignore":[],"build":{"directory":"dist/build"},"exports":[]}';
  const res = compileDirectoryWorkspace(
    cfg,
    [{ path: 'assets/models/main.ashfox', source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  const { model } = product;
  if (!displace) return evaluateAssetQuality({ model, telemetry: product.telemetry });
  const plane = model.scene.nodes['b/root/head/face/neutral']!;
  const moved = { ...plane, transform: { ...plane.transform, position: [3, 10, -7.52] as const } };
  return evaluateAssetQuality({
    model: {
      ...model,
      scene: { ...model.scene, nodes: { ...model.scene.nodes, [plane.id]: moved } },
    },
    telemetry: product.telemetry,
  });
};

const assertSuggestedFixShape = (fix: AuditSuggestedFix | undefined): AuditSuggestedFix => {
  assert.ok(fix && fix.target.length > 0 && fix.field.length > 0 && fix.hint.length > 0);
  if (fix.delta !== undefined) {
    assert.equal(fix.delta.length, 3);
    for (const v of fix.delta) assert.equal(typeof v, 'number');
  }
  return fix;
};

const makeVehicleCase = (opts: {
  readonly doorPivotL?: string;
  readonly doorPivotR?: string;
  readonly cabGeometry: string;
  readonly doorGeometryL: string;
  readonly doorGeometryR: string;
  readonly solidOnly?: boolean;
}): string => {
  const cabCharts = opts.solidOnly
    ? ['body']
    : ['floor', 'firewall', 'a_pillar', 'b_pillar', 'rear_wall', 'roof'];
  const chartDecls = cabCharts
    .map((c) => `chart ${c} { layout = box; coverage = opaque; }`)
    .join('\n    ');
  const chartFills = cabCharts
    .map(
      (c) =>
        `chart ${c} { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }`,
    )
    .join('\n      ');
  return `ashfox 1
model main {
  resource TestRig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint chassis { parent = root; role=chest; channels = (position, rotation); }
    joint door_l { parent = chassis; role=prop;attachment=door; channels = rotation; mirror = door_r; }
    joint door_r { parent = chassis; role=prop;attachment=door; channels = rotation; mirror = door_l; }
    anchor seat_driver { role = seat; joint = chassis; offset = (-4.5u, 5u, -2.5u); }
  }
  skeleton TestSkel : TestRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind chassis { parent_origin = (0u, 6u, 0u); }
    bind door_l { parent_origin = ${opts.doorPivotL ?? '(-10u, 2u, -9.5u)'}; }
    bind door_r { parent_origin = ${opts.doorPivotR ?? '(10u, 2u, -9.5u)'}; }
  }
  motion door_open : TestRig {
    duration = 0.8s; fps = 30; loop = once;
    track door_l.rotation {
      key 0s = (0deg, 0deg, 0deg) ease_out;
      key 0.4s = (0deg, -65deg, 0deg) ease_in_out;
      key 0.8s = (0deg, 0deg, 0deg) ease_in_out;
    }
    track door_r.rotation {
      key 0s = (0deg, 0deg, 0deg) ease_out;
      key 0.4s = (0deg, 65deg, 0deg) ease_in_out;
      key 0.8s = (0deg, 0deg, 0deg) ease_in_out;
    }
  }
  resource Skin : surface_contract {
    ${chartDecls}
    chart door { layout = box; coverage = opaque; }
    material = double;
  }
  surface surf: Skin {
    material = double;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #101218; metal = (#384452, #586c82, #8aa0ba); trim = (#242a34, #404a5c, #68768f); }
      ${chartFills}
      chart door { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: TestRig;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone chassis to skeleton.chassis;
    bind bone door_l to skeleton.door_l;
    bind bone door_r to skeleton.door_r;
    geometry {
      bone root {
        bone chassis {
          ${opts.cabGeometry}
          bone door_l { ${opts.doorGeometryL} }
          bone door_r { ${opts.doorGeometryR} }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = TestSkel;
  motions = [door_open];
  use main : Body { skeleton = TestRig; skin = surf; }
}`;
};

const hollowCab = `
  cube floor_pan { origin = (-9u, 8u, -11.5u); size = (18u, 1u, 15u); surface = skin.floor; }
  cube firewall { origin = (-9u, 9u, -11.5u); size = (18u, 4u, 2u); surface = skin.firewall; }
  cube a_pillar_l { origin = (-10u, 8u, -11.5u); size = (1u, 11u, 2u); mirror_x = a_pillar_r; surface = skin.a_pillar; }
  cube b_pillar_l { origin = (-10u, 8u, 0.5u); size = (1u, 11u, 3u); mirror_x = b_pillar_r; surface = skin.b_pillar; }
  cube rear_wall { origin = (-9u, 9u, 1.5u); size = (18u, 10u, 2u); surface = skin.rear_wall; }
  cube roof { origin = (-10u, 19u, -11.5u); size = (20u, 1u, 15u); surface = skin.roof; }
`;

const testVehicleCabinSuggestedFixes = (): void => {
  const solidCab = compileModel(
    makeVehicleCase({
      solidOnly: true,
      cabGeometry: `cube solid_cab { origin = (-10u, 8u, -11.5u); size = (20u, 11u, 15u); surface = skin.body; }`,
      doorGeometryL: `cube panel_l { origin = (-11u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`,
      doorGeometryR: `cube panel_r { origin = (10u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`,
    }),
  );
  const seatGate: AuditFinding = solidCab.hardGates.find((g) => g.id === 'seat_cavity_clearance')!;
  const seatFix = assertSuggestedFixShape(seatGate.suggestedFix);
  assert.equal(seatFix.target, 'anchor:seat_driver');
  assert.equal(seatFix.field, 'offset');
  assert.ok(seatFix.delta && seatFix.delta.some((v) => v !== 0));
  const seatDed = solidCab.topDeductions.find((d) => d.metricId === 'gate.seat_cavity_clearance');
  assert.deepEqual(seatDed?.suggestedFix, seatFix);

  const floatingDoor = compileModel(
    makeVehicleCase({
      doorPivotL: '(-12u, 2u, -6u)',
      doorPivotR: '(12u, 2u, -6u)',
      cabGeometry: hollowCab,
      doorGeometryL: `cube panel_l { origin = (-10u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`,
      doorGeometryR: `cube panel_r { origin = (9u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`,
    }),
  );
  const doorGate = floatingDoor.hardGates.find((g) => g.id === 'door_hinge_flush')!;
  const doorFix = assertSuggestedFixShape(doorGate.suggestedFix);
  assert.equal(doorFix.target, 'door_l');
  assert.equal(doorFix.field, 'parent_origin');
  assert.deepEqual(doorFix.delta, [2, 0, 0]);
};

const testAnatomySuggestedFixes = (): void => {
  const exprSource = `ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint head { parent = root; role = head; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind head { parent_origin = (0u, 8u, -5u); }
  }
  resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; }
    chart eye { layout = flat; coverage = opaque; }
    material = cutout;
  }
  surface s: Skin {
    material = cutout;
    texture t {
      background = bg; background_alpha = 0;
      palette { bg = #000000; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); iris = (#1d6c78, #30a0b0, #6bd2e0); }
      chart body { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }
      chart eye { layout = flat; fill = light; grain = none; pattern border { paint = iris; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone head to skeleton.head;
    geometry {
      bone root {
        cube base { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; }
        bone head {
          cube skull { origin = (-4u, 8u, -5u); size = (8u, 8u, 8u); surface = skin.body; }
          expression_slot face { origin = (3u, 10u, -5u); size = (6u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
}`;
  const first = compileModel(exprSource, true);
  const second = compileModel(exprSource, true);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const overhangGate = first.hardGates.find((g) => g.id === 'no_overhanging_expression_slots')!;
  assert.equal(overhangGate.passed, false);
  const fix = assertSuggestedFixShape(overhangGate.suggestedFix);
  assert.equal(fix.target, 'b/root/head/face/neutral');
  assert.equal(fix.field, 'origin');
  assert.deepEqual(fix.delta, [0, 0, 2.52]);
  const corrected = compileModel(exprSource);
  assert.equal(
    corrected.hardGates.find((g) => g.id === 'no_overhanging_expression_slots')?.passed,
    true,
  );
};

const testWatertightSuggestedFixes = (): void => {
  const [w, h, d] = [11, 10, 11] as const;
  const buildBad = (mode: 'unmitered' | 'unbacked' | 'buried' | 'ridge_pocket'): StructureGrid => {
    const voxels = new Int32Array(w * h * d).fill(-1);
    const states = ['minecraft:air'];
    const stateIdx = new Map<string, number>([['minecraft:air', 0]]);
    const set = (x: number, y: number, z: number, state: string): void => {
      let idx = stateIdx.get(state);
      if (idx === undefined) {
        idx = states.length;
        states.push(state);
        stateIdx.set(state, idx);
      }
      voxels[(y * d + z) * w + x] = idx;
    };
    const fill = (
      from: readonly [number, number, number],
      to: readonly [number, number, number],
      st: string,
    ) => {
      for (let y = from[1]; y <= to[1]; y += 1)
        for (let z = from[2]; z <= to[2]; z += 1)
          for (let x = from[0]; x <= to[0]; x += 1) set(x, y, z, st);
    };
    fill([1, 0, 1], [9, 0, 9], 'minecraft:cobblestone');
    fill([1, 1, 1], [9, 4, 9], 'minecraft:stone_bricks');
    fill([2, 1, 2], [8, 4, 8], 'minecraft:air');
    set(5, 1, 9, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
    set(5, 2, 9, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
    set(5, 1, 5, 'minecraft:torch');
    fill([1, 5, 1], [9, 6, 9], 'minecraft:spruce_planks');
    fill([5, 7, 1], [9, 7, 5], 'minecraft:spruce_planks');
    set(4, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
    set(5, 7, 6, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
    set(5, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=inner_right]');
    if (mode === 'unmitered')
      set(5, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
    if (mode === 'unbacked') {
      set(5, 6, 5, 'minecraft:air');
      set(4, 6, 5, 'minecraft:air');
    }
    if (mode === 'buried') {
      set(6, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
      set(6, 8, 5, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
    }
    if (mode === 'ridge_pocket') {
      set(3, 8, 5, 'minecraft:spruce_slab[type=bottom]');
      set(3, 7, 5, 'minecraft:air');
      set(3, 7, 4, 'minecraft:spruce_stairs[facing=south,half=bottom,shape=straight]');
      set(3, 7, 6, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
      set(4, 8, 5, 'minecraft:air');
      set(4, 7, 5, 'minecraft:air');
      set(6, 8, 5, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
    }
    return {
      id: `watertight_${mode}`,
      trim: testStructureCatalog.trim,
      dataVersion: 3955,
      density: 2,
      seed: 1,
      size: [w, h, d],
      get states() {
        return states.map(cell);
      },
      voxels: publishReadonly(voxels),
      customTags: new Array<string | null>(w * h * d).fill(null),
      customPlacements: [],
      floors: [],
      rooms: [],
      openings: [],
      sockets: [],
      hasRoofTrim: false,
      roofCount: 1,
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
  const lighting: StructureLightingField = {
    size: [w, h, d],
    sky: new Uint8Array(w * h * d),
  };
  const mesh: StructureBakedMesh = {
    batches: [],
    textures: {},
    instances: [],
    rawFaceCount: 0,
    mergedQuadCount: 0,
  };
  const expected: Readonly<
    Record<'unmitered' | 'unbacked' | 'buried' | 'ridge_pocket', readonly [number, number, number]>
  > = {
    unmitered: [5, 7, 5],
    unbacked: [5, 6, 5],
    buried: [6, 8, 5],
    ridge_pocket: [4, 8, 5],
  };
  for (const mode of ['unmitered', 'unbacked', 'buried', 'ridge_pocket'] as const) {
    const rep = evaluateStructureQuality(buildBad(mode), 0, lighting, mesh, []);
    const gate = rep.hardGates.find((g) => g.id === 'roof_watertight')!;
    assert.equal(gate.passed, false);
    const fix = assertSuggestedFixShape(gate.suggestedFix);
    assert.deepEqual(fix.delta, expected[mode], `Unexpected delta for ${mode}`);
    const ded = rep.topDeductions.find((d) => d.metricId === 'gate.roof_watertight');
    assert.deepEqual(ded?.suggestedFix, fix);
  }
};

const testHardGatesAndWeaponGripFixes = (): void => {
  const ungroundedSrc = `ashfox 1
model main {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Skin : surface_contract {
    chart b1 { layout = box; coverage = opaque; }
    chart b2 { layout = box; coverage = opaque; }
    chart b3 { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080); }
      chart b1 { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
      chart b2 { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
      chart b3 { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube decoy_slab { origin = (-6u, 4u, -1u); size = (2u, 2u, 2u); surface = skin.b2; }
        cube main_box { origin = (-4u, 3u, -4u); size = (8u, 8u, 8u); surface = skin.b1; }
        cube inner_buried { origin = (-1u, 5u, -1u); size = (2u, 2u, 2u); surface = skin.b2; }
        cube floating_bit { origin = (8u, 5u, -1u); size = (2u, 2u, 2u); surface = skin.b3; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
}`;
  const ungroundedFloatBuried = compileModel(ungroundedSrc);
  const gate = (id: string) => ungroundedFloatBuried.hardGates.find((g) => g.id === id)!;
  const groundGate = gate('ground_contact');
  assert.equal(groundGate.passed, false);
  const groundFix = assertSuggestedFixShape(groundGate.suggestedFix);
  assert.equal(groundFix.target, 'geometry');
  assert.equal(groundFix.field, 'origin');
  assert.deepEqual(groundFix.delta, [0, -3, 0]);
  const groundedSrc = ungroundedSrc.replace(
    /origin = \(([^,]+), ([^u]+)u,/g,
    (_, x: string, y: string) => `origin = (${x}, ${Number(y) + groundFix.delta![1]}u,`,
  );
  assert.equal(
    compileModel(groundedSrc).hardGates.find((g) => g.id === 'ground_contact')?.passed,
    true,
  );
  const floatGate = gate('no_disconnected_floating_parts');
  assert.equal(floatGate.passed, false);
  assert.deepEqual(assertSuggestedFixShape(floatGate.suggestedFix).delta, [-4, 0, 0]);
  const buriedGate = gate('no_buried_hidden_cubes');
  assert.equal(buriedGate.passed, false);
  const buriedFix = assertSuggestedFixShape(buriedGate.suggestedFix);
  assert.equal(buriedFix.delta?.[1], 6.1);
  assert.match(buriedFix.hint, /main_box/);
  const gripSrc = `ashfox 1
model main {
  resource PalmPort : socket_contract { role=grip; }
  resource HRig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint hand_r { parent = root; role=end_limb;limb=arm;side=right; channels = rotation; }
    socket weapon_mount: PalmPort {
      joint = hand_r; capacity = one;
      frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); }
    }
  }
  skeleton HSkel : HRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind hand_r { parent_origin = (0u, 8u, 0u); }
  }
  resource Skin : surface_contract {
    chart p { layout = box; coverage = opaque; }
    chart h { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080); }
      chart p { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
      chart h { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Holder {
    requires rig skeleton: HRig;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone hand_r to skeleton.hand_r;
    geometry { bone root { bone hand_r { cube palm { origin = (-1u, 7u, -1u); size = (2u, 2u, 2u); surface = skin.p; } } } }
  }
  component Sword {
    requires socket grip: PalmPort;
    requires surface skin: Skin;
    bind socket grip to bone root { frame { origin = (0u, 0u, 0u); x = (1,0,0); y = (0,1,0); z = (0,0,1); } }
    geometry { bone root { cube hilt { origin = (-0.5u, 4u, -0.5u); size = (1u, 6u, 1u); surface = skin.h; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = HSkel;
  use h : Holder { skeleton = HRig; skin = s; }
  use w : Sword { skin = s; }
  connect skeleton.weapon_mount -> w.grip;
}`;
  const gripBad = compileModel(gripSrc);
  const gripGate = gripBad.hardGates.find((g) => g.id === 'handheld_grip_alignment')!;
  assert.equal(gripGate.passed, false);
  const gripFix = assertSuggestedFixShape(gripGate.suggestedFix);
  assert.equal(gripFix.field, 'origin');
  assert.match(gripFix.target, /hilt$/);
  assert.deepEqual(gripFix.delta, [0, -4, 0]);
  const gripFixed = compileModel(
    gripSrc.replace('(-0.5u, 4u, -0.5u)', `(-0.5u, ${4 + gripFix.delta![1]}u, -0.5u)`),
  );
  assert.equal(gripFixed.hardGates.find((g) => g.id === 'handheld_grip_alignment')?.passed, true);
};

testVehicleCabinSuggestedFixes();
testAnatomySuggestedFixes();
testWatertightSuggestedFixes();
testHardGatesAndWeaponGripFixes();
console.log('ashfox suggestedFix contract & auditor tests ok');
