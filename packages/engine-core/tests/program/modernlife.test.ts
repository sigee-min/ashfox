import { testTable } from '../support/atlas';
import { testVehicleLanes } from '../support/vehiclelanes';
import type { WorldCompiledLane, WorldCompiledSettlement } from '../../src/compiler/world/contract';
import { laneLength } from '../../src/compiler/world/village/laneLength';
import { planVehicles } from '../../src/compiler/world/village/vehicles';
import { alleyAreaM2 } from '../../src/compiler/world/village/villageTrees';
import { worldLifeModels } from '../../../../packages/library/sdk/spec/lifeModels';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createWorldLifeController,
  type AshfoxWorldLifeMeta,
} from '../../../../packages/library/sdk/three/adapters/v185';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { fixtureSource, fixturePath } from '../support/fixtures';
import { createRecordScope } from '../../src/project/stdlib/records';
import { resolveFixtures } from '../../src/compiler/world/village/propCatalog';
import {
  collectInstancedProps,
  type InstancedWorldProp,
} from '../../src/export/targets/gltf/world/worldScatterBatch';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';
import { syntheticNpcKit } from '../support/npckit';
import type { CompiledModel } from '../../src/model/compiled';
import { testModelWorkspace } from '../support/propbundle';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { transitGrid } from '../support/district';
const MODERN_LIFE: AshfoxWorldLifeMeta = {
  ambientEmitters: [],
  residents: [
    {
      id: 'commuter_1',
      trade: 'commuter',
      carry: 'none' as const,
      speedMps: 1.2,
      model: 'npc_commuter_suit',
      loops: [
        {
          stages: ['dawn', 'noon', 'golden_hour', 'night'],
          points: [
            [0, 24, 0],
            [10, 24, 0],
            [0, 24, 0],
          ],
          stops: [{ at: 0, activity: 'door', facingDeg: 0, dwellS: 2 }],
        },
      ],
    },
  ],
  animals: [],
  flocks: [],
  residentModels: ['npc_commuter_suit'],
  vehicles: [
    {
      id: 'veh_1',
      model: 'parked_sedan',
      kind: 'sedan',
      color: 0xc4cad2,
      speedMps: 6.5,
      points: [
        [-20, 24, 2],
        [20, 24, 2],
      ],
      closed: false,
      stages: ['dawn', 'noon', 'golden_hour', 'night'],
    },
    {
      id: 'veh_2',
      model: 'urban_taxi',
      kind: 'taxi',
      color: 0xe6b422,
      speedMps: 7.0,
      points: [
        [20, 24, -2],
        [-20, 24, -2],
      ],
      closed: false,
      stages: ['dawn', 'noon', 'golden_hour', 'night'],
    },
    {
      id: 'veh_3',
      model: 'parked_van',
      kind: 'van',
      color: 0xe4e6e8,
      speedMps: 5.2,
      points: [
        [2, 24, -20],
        [2, 24, 20],
      ],
      closed: false,
      stages: ['dawn', 'noon', 'golden_hour', 'night'],
    },
  ],
};
const testVehicleAnimationAndHeadlights = (): void => {
  const root = new THREE.Group();
  const life = createWorldLifeController(root, MODERN_LIFE, {
    npcs: syntheticNpcKit(worldLifeModels(MODERN_LIFE)).kit,
  });
  const sedanMesh = life.group.getObjectByName('ashfoxWorldVehicles_sedan');
  const taxiMesh = life.group.getObjectByName('ashfoxWorldVehicles_taxi');
  const vanMesh = life.group.getObjectByName('ashfoxWorldVehicles_van');
  assert.ok(sedanMesh instanceof THREE.InstancedMesh, 'sedan fleet mesh created');
  assert.ok(taxiMesh instanceof THREE.InstancedMesh, 'taxi fleet mesh created');
  assert.ok(vanMesh instanceof THREE.InstancedMesh, 'van fleet mesh created');
  life.update(0.1, 'noon');
  const m0 = new THREE.Matrix4();
  const m1 = new THREE.Matrix4();
  sedanMesh.getMatrixAt(0, m0);
  life.update(1.0, 'night');
  sedanMesh.getMatrixAt(0, m1);
  const p0 = new THREE.Vector3().setFromMatrixPosition(m0);
  const p1 = new THREE.Vector3().setFromMatrixPosition(m1);
  assert.ok(p0.distanceTo(p1) > 4, 'animated vehicle moves smoothly along lane');
  assert.equal(sedanMesh.visible, true, 'vehicle visible during active stage');

  // Commuters render as their BAT crowd and never carry a medieval night lantern.
  assert.ok(life.group.getObjectByName('life_npc_commuter_suit_crowd'), 'commuter crowd created');
  const commuter = life.group.getObjectByName('life_npc_commuter_suit_crowd')!.children[0];
  assert.ok(commuter instanceof THREE.InstancedMesh);
  const far = { x: 1e6, z: 1e6 };
  life.update(0.1, 'noon', undefined, far);
  const hiddenVersion = commuter.instanceMatrix.version;
  life.update(0.1, 'noon', undefined, far);
  assert.equal(commuter.instanceMatrix.version, hiddenVersion);
  life.update(0.1, 'noon');
  assert.ok(commuter.instanceMatrix.version > hiddenVersion);
  const lanterns = life.group.getObjectByName('ashfoxWorldLife_lanterns');
  assert.ok(lanterns instanceof THREE.InstancedMesh);
  assert.equal(lanterns.count, 0, 'modern commuter does not carry medieval lantern at night');

  life.dispose();
  assert.equal(root.children.length, 0, 'life group removed on dispose');
};

const testWorldPreviewStageValidation = (): void => {
  const spec = validateSinglePreview(
    'world',
    {
      name: 'night_neon',
      camera: { fov: 64 },
      properties: {
        camera: 'perspective',
        stage: 'night',
        position: [-1.5, 26.8, 42],
        target: [0, 31.5, -12],

        width: 960,
        height: 600,
      },
    },
    new Set(),
    'transit.ashfox',
  );
  assert.equal(spec.stage, 'night');
  assert.deepEqual(spec.position, [-1.5, 26.8, 42]);
  assert.deepEqual(spec.target, [0, 31.5, -12]);

  assert.throws(
    () =>
      validateSinglePreview(
        'world',
        { name: 'bad_stage', properties: { stage: 'silhouette' } },
        new Set(),
        'transit.ashfox',
      ),
    /Invalid stage/,
  );
  assert.throws(
    () =>
      validateSinglePreview(
        'world',
        { name: 'half_cam', properties: { position: [0, 10, 0] } },
        new Set(),
        'transit.ashfox',
      ),
    /position and target must be specified together/,
  );
  assert.throws(
    () =>
      validateSinglePreview(
        'model',
        { name: 'bad_pos', properties: { position: [0, 10, 0] } },
        new Set(),
        'hero.ashfox',
      ),
    /position requires world asset/,
  );
};

const testLaneLength = (station: WorldCompiledSettlement): void => {
  // A change of elevation alone contributes no horizontal travel or tree coverage.
  for (const [points, expected] of [
    [[], 0],
    [[[2, 0, 1]], 0],
    [
      [
        [0, 0, 0],
        [0, 40, 0],
      ],
      0,
    ],
    [
      [
        [0, 0, 0],
        [3, 40, 4],
        [3, 40, 4],
        [9.5, 40, 4],
      ],
      11.5,
    ],
    [
      [
        [0, 0, 0],
        [3, 40, 4],
        [3, 1, 4],
        [10, 1, 4],
      ],
      12,
    ],
  ] as const) {
    const road: WorldCompiledLane = { id: 'lane', rank: 'secondary', width: 4, points };
    assert.equal(laneLength(points), expected);
    assert.equal(alleyAreaM2([road]), expected * 4);
    const loops = planVehicles({ ...station, village: { ...station.village!, lanes: [road] } });
    assert.deepEqual(
      loops.map((loop) => loop.points),
      expected === 12
        ? [
            [
              [-0.77, 0, 0.58],
              [2.23, 40, 4.58],
              [3, 1, 4.96],
              [10, 1, 4.96],
            ],
          ]
        : [],
    );
  }
};

const product = transitGrid();
const testTransitGridCompilation = (): void => {
  const crossing = product.settlements.find((s) => s.name === 'station');
  assert.equal(crossing?.theme?.tag, 'modern_urban');
  assert.ok(crossing?.village);
  testLaneLength(crossing);
  testVehicleLanes(crossing);
  const life = product.worldState?.life;
  assert.ok(life && life.residents.length > 0, 'transit has commuters');
  assert.ok(
    life.residents.every((r) => r.trade === 'commuter'),
    'all modern_urban residents have commuter trade',
  );
  assert.deepEqual(
    life.residentModels,
    ['npc_commuter_casual', 'npc_commuter_coat', 'npc_commuter_suit'],
    'commuters render as the imported commuter archetypes',
  );
  assert.ok((life.vehicles?.length ?? 0) > 0, 'transit compiles arterial lane vehicles');
  assert.ok(
    crossing?.village?.props.some((p) => p.kind === 'parked_vehicle'),
    'transit places curbside parked vehicles',
  );
};

const decomposeInstance = (
  mesh: THREE.InstancedMesh,
): { readonly pos: THREE.Vector3; readonly scale: number } => {
  const m = new THREE.Matrix4();
  mesh.getMatrixAt(0, m);
  const e = m.elements;
  return {
    pos: new THREE.Vector3().setFromMatrixPosition(m),
    scale: Math.hypot(e[0]!, e[1]!, e[2]!),
  };
};

const OPEN_AND_CLOSED_LIFE: AshfoxWorldLifeMeta = {
  ambientEmitters: [],
  residents: [],
  residentModels: [],
  animals: [],
  flocks: [],
  vehicles: [
    {
      id: 'open_lane_1',
      model: 'parked_sedan',
      kind: 'sedan',
      color: 0xc4cad2,
      speedMps: 10,
      points: [
        [-15, 24, 2],
        [15, 24, 2],
      ],
      closed: false,
      stages: ['noon'],
    },
    {
      id: 'closed_loop_1',
      model: 'urban_taxi',
      kind: 'taxi',
      color: 0xe6b422,
      speedMps: 10,
      points: [
        [-10, 24, -10],
        [10, 24, -10],
        [10, 24, 10],
        [-10, 24, 10],
      ],
      closed: true,
      stages: ['noon'],
    },
  ],
};

const testOpenTrackEndpointReset = (): void => {
  const viewer = { x: 0, z: 2 };
  const root = new THREE.Group();
  const life = createWorldLifeController(root, OPEN_AND_CLOSED_LIFE, {
    npcs: syntheticNpcKit(worldLifeModels(OPEN_AND_CLOSED_LIFE)).kit,
  });
  const openMesh = life.group.getObjectByName('ashfoxWorldVehicles_sedan') as THREE.InstancedMesh;
  const closedMesh = life.group.getObjectByName('ashfoxWorldVehicles_taxi') as THREE.InstancedMesh;
  let prevOpen: THREE.Vector3 | undefined;
  let prevClosed: THREE.Vector3 | undefined;
  let phase = 0; // 0 = before reset, 1 = saw visible, 2 = saw hidden, 3 = visible after reset
  const dt = 0.2;
  const maxStep = 10 * dt + 0.05;
  for (let step = 0; step < 30; step += 1) {
    life.update(dt, 'noon', undefined, viewer);
    const open = decomposeInstance(openMesh);
    if (open.scale > 0) {
      if (prevOpen) assert.ok(open.pos.distanceTo(prevOpen) <= maxStep, 'open track jumped');
      prevOpen = open.pos;
      phase = phase === 0 ? 1 : phase === 2 ? 3 : phase;
    } else {
      prevOpen = undefined;
      if (phase === 1) phase = 2;
    }
    const closed = decomposeInstance(closedMesh);
    assert.equal(closed.scale, 1, 'closed-track vehicle stays continuously visible');
    if (prevClosed) assert.ok(closed.pos.distanceTo(prevClosed) <= maxStep, 'closed track jumped');
    prevClosed = closed.pos;
  }
  assert.equal(phase, 3, 'open track must hide endpoint reset and resume cleanly');
  life.dispose();
};

const readVertexLinearRgb = (
  writer: GltfBinaryWriter,
  meshes: readonly GltfMesh[],
): readonly (readonly [number, number, number])[] => {
  const bytes = writer.toUint8Array();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: [number, number, number][] = [];
  const seenAccessors = new Set<number>();
  for (const mesh of meshes) {
    for (const prim of mesh.primitives) {
      const idx = prim.attributes.COLOR_0;
      if (idx === undefined || seenAccessors.has(idx)) continue;
      seenAccessors.add(idx);
      const acc = writer.state.accessors[idx]!;
      const bv = writer.state.bufferViews[acc.bufferView!]!;
      const compSize = acc.componentType === 5126 ? 4 : acc.componentType === 5123 ? 2 : 1;
      const stride = bv.byteStride ?? compSize * 4;
      const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
      const readCh = (off: number): number => {
        if (acc.componentType === 5126) return view.getFloat32(off, true);
        if (acc.componentType === 5123) return view.getUint16(off, true) / 65535;
        return view.getUint8(off) / 255;
      };
      for (let v = 0; v < acc.count; v += 1) {
        const at = base + v * stride;
        out.push([readCh(at), readCh(at + compSize), readCh(at + compSize * 2)]);
      }
    }
  }
  return out;
};

const toColorRgbKeys = (rgbList: readonly (readonly [number, number, number])[]): Set<string> => {
  const keys = new Set<string>();
  for (const [r, g, b] of rgbList) {
    keys.add(`${Math.round(r * 255) >> 2},${Math.round(g * 255) >> 2},${Math.round(b * 255) >> 2}`);
  }
  return keys;
};

// Change only the painted panels, leaving the post faces available for instancing.
const sedanPaints = () => {
  const models = new Map<string, CompiledModel>();
  for (const [name, coat] of [
    ['parked_sedan', '#275aca'],
    ['parked_sedan_ochre', '#ff892a'],
  ] as const) {
    const { cfg, files } = testModelWorkspace(['parked_sedan'], true);
    const painted = files.map((f) => ({
      path: f.path.replace('parked_sedan', name),
      source: f.source
        .replace('model parked_sedan', 'model ' + name)
        .replace('palette { rim =', 'palette { enamel = ramp(' + coat + ', metal); rim =')
        .replace(
          'chart body { layout = box; fill = coat;',
          'chart body { layout = box; fill = enamel;',
        ),
    }));
    const result = compileDirectoryWorkspace(
      cfg.replaceAll('parked_sedan', name),
      painted,
      loadStdLibsCached(),
    );
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    const product = result.products[0]!;
    assert.equal(product.kind, 'model');
    models.set(name, product.model);
  }
  return models;
};
const paints = sedanPaints();
const exportSedans = (sedans: readonly InstancedWorldProp[], useInstancing = true) => {
  const writer = new GltfBinaryWriter();
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [{ name: 't0' }, { name: 't1' }, { name: 't2' }];
  appendCoalescedChunkScatter(
    sedans,
    'metro_sedan_test',
    writer,
    meshes,
    nodes,
    [0, 1, 2],
    { surface: testTable, solid: 0, emissive: -1 },
    paints,
    useInstancing,
  );
  return { writer, meshes, nodes };
};

const testParkedSedanModelExport = (): void => {
  const placements: InstancedWorldProp[] = Array.from({ length: 48 }, (_, idx) => ({
    asset: 'parked_sedan' as const,
    position: [-50 + idx * 7.5, 8, idx % 2 === 0 ? 4.2 : -4.2],
    rotationY: idx % 2 === 0 ? 0 : Math.PI,
    scale: 1,
  }));
  const source = fixtureSource.replace('parked_sedan_blue', 'parked_sedan_ochre');
  const scope = createRecordScope([fixturePath], (path) =>
    path === fixturePath ? source : undefined,
  );
  const fixtures = resolveFixtures(scope.records);
  const sedans = collectInstancedProps({ ...product, fixtures, models: paints }, placements);
  assert.equal(sedans.length, 48);
  assert.deepEqual(
    sedans[0]!.paints?.filter((id) => paints.has(id)),
    [...paints.keys()],
  );
  const single = exportSedans([sedans[0]!], false);
  const singleRgb = readVertexLinearRgb(single.writer, single.meshes);
  const singleColors = toColorRgbKeys(singleRgb);
  assert.ok(singleColors.size >= 2, 'compiled parked_sedan model carries multi-material palette');
  const merged = exportSedans(sedans, false);
  const mergedColors = toColorRgbKeys(readVertexLinearRgb(merged.writer, merged.meshes));
  assert.ok(mergedColors.size > singleColors.size, 'merged export preserves paint variety');
  for (const useInstancing of [false, true]) {
    const allA = exportSedans(sedans, useInstancing);
    const allB = exportSedans(sedans, useInstancing);
    assert.equal(
      Buffer.compare(allA.writer.toUint8Array(), allB.writer.toUint8Array()),
      0,
      `parked sedan export (instancing=${useInstancing}) must be deterministic`,
    );
    const allRgb = readVertexLinearRgb(allA.writer, allA.meshes);
    assert.ok(allRgb.length > 0, `parked sedan export (instancing=${useInstancing}) emits COLOR_0`);
    if (useInstancing) {
      assert.deepEqual(
        toColorRgbKeys(allRgb),
        mergedColors,
        'instanced export preserves all paints',
      );
      const sedanInstancedGroup = allA.nodes.find((node) => {
        const instExt = node.extensions?.EXT_mesh_gpu_instancing;
        if (!instExt || node.mesh === undefined) return false;
        const count = allA.writer.state.accessors[instExt.attributes.TRANSLATION]?.count ?? 0;
        return count === sedans.length;
      });
      assert.ok(
        sedanInstancedGroup,
        'instanced parked sedan export must emit a GPU-instanced group for all 48 sedans',
      );
    }
  }
};

testVehicleAnimationAndHeadlights();
testOpenTrackEndpointReset();
testWorldPreviewStageValidation();
testTransitGridCompilation();
testParkedSedanModelExport();
console.log('modern living city commuters, vehicles, and world preview stage tests passed');
