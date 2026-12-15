import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  sampleComposedQuaternionChannel,
  virtualLibrarySpecifierFromPath,
} from '../../src';
import { quatAngleDeg, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { buildChannelLookup, poseBonesAt } from '../../src/audit/model/poseObb';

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

const workspaceConfig = (entryName = 'main', fileName = 'main.ashfox'): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'audit-vehicle-cabin',
    packages: [
      {
        name: 'audit-vehicle-cabin',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path: fileName }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const compileAndAudit = (source: string, entryName = 'main', fileName = 'main.ashfox') => {
  const res = compileDirectoryWorkspace(
    workspaceConfig(entryName, fileName),
    [{ path: `assets/models/${fileName}`, source }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  return evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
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
  resource SeatMount : socket_contract {}
  resource TestRig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint chassis { parent = root; role=chest; channels = (position, rotation); }
    joint door_l { parent = chassis; role=prop;attachment=door; channels = rotation; mirror = door_r; }
    joint door_r { parent = chassis; role=prop;attachment=door; channels = rotation; mirror = door_l; }
    anchor seat_driver { role = seat; joint = chassis; offset = (-4.5u, 5u, -2.5u); }
    socket driver_seat: SeatMount {
      joint = chassis;
      capacity = one;
      frame { origin = (-4.5u, 5u, -2.5u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    }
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

const flushDoorL = `cube panel_l { origin = (-10u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`;
const flushDoorR = `cube panel_r { origin = (9u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`;

// 1. Hollow cabin + A-pillar flush doors pass both seat_cavity_clearance and door_hinge_flush
const validReport = compileAndAudit(
  makeVehicleCase({
    cabGeometry: hollowCab,
    doorGeometryL: flushDoorL,
    doorGeometryR: flushDoorR,
  }),
);
assert.equal(
  validReport.hardGates.find((g) => g.id === 'seat_cavity_clearance')?.passed,
  true,
  JSON.stringify(validReport.hardGates),
);
assert.equal(
  validReport.hardGates.find((g) => g.id === 'door_hinge_flush')?.passed,
  true,
  JSON.stringify(validReport.hardGates),
);

// 2. Solid-block cab buries seat_driver/driver_seat clearance and fails seat_cavity_clearance
const solidCabReport = compileAndAudit(
  makeVehicleCase({
    solidOnly: true,
    cabGeometry: `cube solid_cab { origin = (-10u, 8u, -11.5u); size = (20u, 11u, 15u); surface = skin.body; }`,
    doorGeometryL: `cube panel_l { origin = (-11u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`,
    doorGeometryR: `cube panel_r { origin = (10u, 8u, -9.5u); size = (1u, 11u, 10u); surface = skin.door; }`,
  }),
);
assert.equal(solidCabReport.hardGates.find((g) => g.id === 'seat_cavity_clearance')?.passed, false);

// 3. Floating/detached door pivot (> 0.25u from door solid) fails door_hinge_flush
const floatingDoorReport = compileAndAudit(
  makeVehicleCase({
    doorPivotL: '(-12u, 2u, -6u)',
    doorPivotR: '(12u, 2u, -6u)',
    cabGeometry: hollowCab,
    doorGeometryL: flushDoorL,
    doorGeometryR: flushDoorR,
  }),
);
assert.equal(floatingDoorReport.hardGates.find((g) => g.id === 'door_hinge_flush')?.passed, false);

// 4. Mid-door hinge extending forward into A-pillar fails door_hinge_flush when opened
const clippingDoorReport = compileAndAudit(
  makeVehicleCase({
    doorPivotL: '(-10u, 2u, -5u)',
    doorPivotR: '(10u, 2u, -5u)',
    cabGeometry: hollowCab,
    doorGeometryL: flushDoorL,
    doorGeometryR: flushDoorR,
  }),
);
assert.equal(clippingDoorReport.hardGates.find((g) => g.id === 'door_hinge_flush')?.passed, false);

// 5. Rotated SeatMount socket probes along its socket up-axis (+Y of socket frame)
const rotatedSeatSource = `ashfox 1
model main {
  resource SeatMount : socket_contract {}
  resource RotRig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint chassis { parent = root; role=chest; channels = (position, rotation); }
    socket driver_seat: SeatMount {
      joint = chassis;
      capacity = one;
      frame { origin = (0u, 8u, -3u); x = (1, 0, 0); y = (0, 0, -1); z = (0, 1, 0); }
    }
  }
  skeleton RotSkel : RotRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind chassis { parent_origin = (0u, 6u, 0u); }
  }
  resource Skin : surface_contract {
    chart base { layout = box; coverage = opaque; }
    chart blocker { layout = box; coverage = opaque; }
    material = double;
  }
  surface surf: Skin {
    material = double;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #101218; metal = (#384452, #586c82, #8aa0ba); trim = (#242a34, #404a5c, #68768f); }
      chart base { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart blocker { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: RotRig;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone chassis to skeleton.chassis;
    geometry {
      bone root {
        bone chassis {
          cube floor_base { origin = (-6u, 0u, -6u); size = (12u, 2u, 12u); surface = skin.base; }
          cube front_wall { origin = (-6u, 2u, -9u); size = (12u, 14u, 3u); surface = skin.blocker; }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = RotSkel;
  use main : Body { skeleton = RotRig; skin = surf; }
}`;
const rotatedSeatReport = compileAndAudit(rotatedSeatSource);
assert.equal(
  rotatedSeatReport.hardGates.find((g) => g.id === 'seat_cavity_clearance')?.passed,
  false,
);

// 6. Mounted occupant component connected to driver_seat does not fail seat_cavity_clearance
const occupiedCabSource = `ashfox 1
model main {
  resource SeatMount : socket_contract {}
  resource TestRig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint chassis { parent = root; role=chest; channels = (position, rotation); }
    joint door_l { parent = chassis; role=prop;attachment=door; channels = rotation; mirror = door_r; }
    joint door_r { parent = chassis; role=prop;attachment=door; channels = rotation; mirror = door_l; }
    anchor seat_driver { role = seat; joint = chassis; offset = (-4.5u, 5u, -2.5u); }
    socket driver_seat: SeatMount {
      joint = chassis;
      capacity = one;
      frame { origin = (-4.5u, 5u, -2.5u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    }
  }
  skeleton TestSkel : TestRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind chassis { parent_origin = (0u, 6u, 0u); }
    bind door_l { parent_origin = (-10u, 2u, -9.5u); }
    bind door_r { parent_origin = (10u, 2u, -9.5u); }
  }
  resource Skin : surface_contract {
    chart floor { layout = box; coverage = opaque; }
    chart firewall { layout = box; coverage = opaque; }
    chart a_pillar { layout = box; coverage = opaque; }
    chart b_pillar { layout = box; coverage = opaque; }
    chart rear_wall { layout = box; coverage = opaque; }
    chart roof { layout = box; coverage = opaque; }
    chart door { layout = box; coverage = opaque; }
    chart occupant { layout = box; coverage = opaque; }
    material = double;
  }
  surface surf: Skin {
    material = double;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #101218; metal = (#384452, #586c82, #8aa0ba); trim = (#242a34, #404a5c, #68768f); }
      chart floor { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart firewall { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart a_pillar { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart b_pillar { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart rear_wall { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart roof { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart door { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
      chart occupant { layout = box; fill = metal; pattern border { paint = trim; width = 1px; edges = all; } }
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
          ${hollowCab}
          bone door_l { ${flushDoorL} }
          bone door_r { ${flushDoorR} }
        }
      }
    }
  }
  component Driver {
    requires socket seat: SeatMount;
    requires surface skin: Skin;
    bind socket seat to bone root { frame { origin = (0u, 0u, 0u); x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
    geometry {
      bone root {
        bone torso {
          cube chest { origin = (-2u, 1u, -1u); size = (4u, 6u, 2u); surface = skin.occupant; }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = TestSkel;
  use main : Body { skeleton = TestRig; skin = surf; }
  use driver : Driver { skin = surf; }
  connect skeleton.driver_seat -> driver.seat;
}`;
const occupiedCabReport = compileAndAudit(occupiedCabSource);
assert.equal(
  occupiedCabReport.hardGates.find((g) => g.id === 'seat_cavity_clearance')?.passed,
  true,
  JSON.stringify(occupiedCabReport.hardGates),
);

// 7. Rotated and scaled owning joint transforms seat_cavity_clearance suggestedFix delta into joint-local space
const rotatedCabRes = compileDirectoryWorkspace(
  workspaceConfig(),
  [
    {
      path: 'assets/models/main.ashfox',
      source: makeVehicleCase({
        solidOnly: true,
        cabGeometry:
          'cube solid_cab { origin = (-9u, 8u, -11.5u); size = (18u, 11u, 15u); surface = skin.body; }',
        doorGeometryL: flushDoorL,
        doorGeometryR: flushDoorR,
      }),
    },
  ],
  virtualLibs,
);
assert.equal(rotatedCabRes.ok, true);
const baseProduct = rotatedCabRes.products[0];
assert.equal(baseProduct?.kind, 'model');
const chassisKey =
  baseProduct.telemetry?.anchors?.find((a) => a.id === 'seat_driver')?.jointId ?? 'chassis';
const chassisNode = baseProduct.model.scene.nodes[chassisKey]!;
assert.ok(chassisNode, `Missing seat owning joint node: ${chassisKey}`);
const withNode = (
  m: typeof baseProduct.model,
  key: string,
  patch: Partial<(typeof baseProduct.model.scene.nodes)[string]>,
) => ({
  ...m,
  scene: {
    ...m.scene,
    nodes: { ...m.scene.nodes, [key]: { ...m.scene.nodes[key]!, ...patch } as typeof chassisNode },
  },
});
const posedModel = withNode(baseProduct.model, chassisKey, {
  transform: { ...chassisNode.transform, rotation: [0, 90, 0], scale: [2, 1, 0.5] },
});
const rotatedSeatBefore = evaluateAssetQuality({
  model: posedModel,
  telemetry: baseProduct.telemetry,
}).hardGates.find((g) => g.id === 'seat_cavity_clearance')!;
assert.equal(rotatedSeatBefore.passed, false);
const delta = rotatedSeatBefore.suggestedFix?.delta;
assert.ok(delta && Math.hypot(delta[0], delta[1], delta[2]) > 0.5);
const shiftVec = (v: readonly [number, number, number]) =>
  [v[0] + delta[0], v[1] + delta[1], v[2] + delta[2]] as const;
const patchedTelemetry = {
  ...baseProduct.telemetry!,
  anchors: (baseProduct.telemetry?.anchors ?? []).map((a) =>
    a.id === 'seat_driver' ? { ...a, offset: shiftVec(a.offset) } : a,
  ),
  rigSockets: (baseProduct.telemetry?.rigSockets ?? []).map((s) =>
    s.id === 'driver_seat' ? { ...s, origin: shiftVec(s.origin) } : s,
  ),
};
const rotatedSeatAfter = evaluateAssetQuality({
  model: posedModel,
  telemetry: patchedTelemetry,
}).hardGates.find((g) => g.id === 'seat_cavity_clearance')!;
assert.equal(rotatedSeatAfter.passed, true, JSON.stringify(rotatedSeatAfter));

// 9. Rest-rotated door converts hinge flush parent_origin fix through door transform
const doorKey = Object.keys(baseProduct.model.scene.nodes).find(
  (k) => k === 'door_l' || k.endsWith('/door_l'),
)!;
const doorNode = baseProduct.model.scene.nodes[doorKey]!;
const panelKey = Object.keys(baseProduct.model.scene.nodes).find((k) => k.endsWith('/panel_l'))!;
const panelNode = baseProduct.model.scene.nodes[panelKey]!;
assert.ok(panelNode.kind === 'cube' && panelNode.geometryMode === 'axis-box');
const rotDoorModel = withNode(
  withNode(baseProduct.model, doorKey, {
    transform: { ...doorNode.transform, rotation: [0, 0, 90] },
  }),
  panelKey,
  { bounds: { from: [-10, 12, -9.5], to: [-9, 23, 0.5] } },
);
const doorRotBefore = evaluateAssetQuality({
  model: rotDoorModel,
  telemetry: baseProduct.telemetry,
}).hardGates.find((g) => g.id === 'door_hinge_flush')!;
assert.equal(doorRotBefore.passed, false);
const dDelta = doorRotBefore.suggestedFix?.delta;
assert.ok(
  dDelta && Math.abs(dDelta[0]) < 0.05 && Math.abs(dDelta[1] - 4) < 0.05,
  JSON.stringify(dDelta),
);
const fixedDoorModel = withNode(rotDoorModel, doorKey, {
  transform: {
    ...doorNode.transform,
    rotation: [0, 0, 90],
    pivot: [
      doorNode.transform.pivot[0] + dDelta[0],
      doorNode.transform.pivot[1] + dDelta[1],
      doorNode.transform.pivot[2] + dDelta[2],
    ],
  },
});
const doorRotAfter = evaluateAssetQuality({
  model: fixedDoorModel,
  telemetry: baseProduct.telemetry,
}).hardGates.find((g) => g.id === 'door_hinge_flush')!;
assert.equal(doorRotAfter.passed, true, JSON.stringify(doorRotAfter));

// 10. Interior STEP quaternion keyframe matches canonical pose and trips door_hinge_flush.
const baseClip = Object.values(baseProduct.model.animations)[0]!;
const doorCh = Object.values(baseClip.channels).find((c) => c.targetNodeId === doorKey)!;
const mkStep = (i: number, timeSeconds: number, y: number) => ({
  ...doorCh.keys[i]!,
  timeSeconds,
  value: [0, y, 0] as const,
  quaternion: quatFromEulerXyzDeg([0, y, 0]),
  interpolation: 'step' as const,
});
const stepCh = { ...doorCh, keys: [mkStep(0, 0, 0), mkStep(1, 0.4, 65), mkStep(2, 0.8, 0)] };
const stepClip = { ...baseClip, channels: { [doorCh.id]: stepCh } };
const stepModel = { ...baseProduct.model, animations: { [baseClip.id]: stepClip } };
const posedQ = poseBonesAt(stepModel.scene.nodes, buildChannelLookup(stepClip), 0.4).get(doorKey)!;
const canonQ = sampleComposedQuaternionChannel(stepCh, 0.4, doorNode.transform.rotation)!;
assert.ok(quatAngleDeg(posedQ.quat, canonQ) < 1e-4);
const stepGate = evaluateAssetQuality({
  model: stepModel,
  telemetry: baseProduct.telemetry,
}).hardGates.find((g) => g.id === 'door_hinge_flush')!;
assert.equal(stepGate.passed, false, 'Expected interior STEP inward door swing to fail');
