import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
  createWorldLifeController,
  type AshfoxWorldLifeMeta,
} from '../../../../library/sdk/three/adapters/v185';
import { TAXI_YELLOW_COLOR } from '../../src/compiler/world/village';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import type { InstancedWorldProp } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';
import { srgb, toLinear } from '../../src/textures/colorSpace';
import { syntheticNpcKit } from '../support/npckit';
import { compileShowcaseWorld } from '../support/showworld';

const MODERN_LIFE: AshfoxWorldLifeMeta = {
  ambientEmitters: [],
  residents: [
    {
      id: 'commuter_1',
      trade: 'commuter',
      archetype: 'npc_commuter_suit',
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
  archetypes: ['npc_commuter_suit'],
  vehicles: [
    {
      id: 'veh_1',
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
    npcs: syntheticNpcKit(MODERN_LIFE.archetypes).kit,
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
      properties: {
        camera: 'perspective',
        stage: 'night',
        position: [-1.5, 26.8, 42],
        target: [0, 31.5, -12],
        fov: 64,
        width: 960,
        height: 600,
      },
    },
    new Set(),
    'metro_crossing.ashfox',
  );
  assert.equal(spec.stage, 'night');
  assert.deepEqual(spec.position, [-1.5, 26.8, 42]);
  assert.deepEqual(spec.target, [0, 31.5, -12]);
  assert.equal(spec.fov, 64);

  assert.throws(
    () =>
      validateSinglePreview(
        'world',
        { name: 'bad_stage', properties: { stage: 'silhouette' } },
        new Set(),
        'metro_crossing.ashfox',
      ),
    /Invalid stage/,
  );
  assert.throws(
    () =>
      validateSinglePreview(
        'world',
        { name: 'half_cam', properties: { position: [0, 10, 0] } },
        new Set(),
        'metro_crossing.ashfox',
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

const testMetroCrossingCompilation = (): void => {
  const product = compileShowcaseWorld('metro_crossing');
  const crossing = product.settlements.find((s) => s.name === 'central_crossing');
  assert.equal(crossing?.regime, 'modern_urban');
  const life = product.worldState?.life;
  assert.ok(life && life.residents.length > 0, 'metro_crossing has commuters');
  assert.ok(
    life.residents.every((r) => r.trade === 'commuter'),
    'all modern_urban residents have commuter trade',
  );
  assert.deepEqual(
    life.archetypes,
    ['npc_commuter_casual', 'npc_commuter_coat', 'npc_commuter_suit'],
    'commuters render as the imported commuter archetypes',
  );
  assert.ok((life.vehicles?.length ?? 0) > 0, 'metro_crossing compiles arterial lane vehicles');
  assert.ok(
    crossing?.village?.props.some((p) => p.kind === 'parked_vehicle'),
    'metro_crossing places curbside parked vehicles',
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
  archetypes: [],
  animals: [],
  flocks: [],
  vehicles: [
    {
      id: 'open_lane_1',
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
  const life = createWorldLifeController(root, OPEN_AND_CLOSED_LIFE);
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

const hasLinearColor = (
  rgbList: readonly (readonly [number, number, number])[],
  target: readonly [number, number, number],
  eps = 0.015,
): boolean =>
  rgbList.some(
    ([r, g, b]) =>
      Math.abs(r - target[0]) <= eps &&
      Math.abs(g - target[1]) <= eps &&
      Math.abs(b - target[2]) <= eps,
  );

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
    { solid: 0, emissive: -1 },
    useInstancing,
  );
  return { writer, meshes, nodes };
};

const testParkedSedanColorVariationInExport = (): void => {
  const expectedTaxiLinear = toLinear(
    srgb(
      ((TAXI_YELLOW_COLOR >> 16) & 0xff) / 255,
      ((TAXI_YELLOW_COLOR >> 8) & 0xff) / 255,
      (TAXI_YELLOW_COLOR & 0xff) / 255,
    ),
  );
  const sedans: InstancedWorldProp[] = Array.from({ length: 48 }, (_, idx) => ({
    asset: 'parked_sedan' as const,
    position: [-50 + idx * 7.5, 8, idx % 2 === 0 ? 4.2 : -4.2],
    rotationY: idx % 2 === 0 ? 0 : Math.PI,
    scale: 1,
  }));
  const nonTaxi = sedans.find((s) => {
    const res = exportSedans([s], false);
    return !hasLinearColor(readVertexLinearRgb(res.writer, res.meshes), expectedTaxiLinear);
  });
  assert.ok(nonTaxi, 'parked sedan set must include a non-taxi variant');
  const single = exportSedans([nonTaxi], false);
  const singleRgb = readVertexLinearRgb(single.writer, single.meshes);
  const singleColors = toColorRgbKeys(singleRgb);
  for (const useInstancing of [false, true]) {
    const allA = exportSedans(sedans, useInstancing);
    const allB = exportSedans(sedans, useInstancing);
    assert.equal(
      Buffer.compare(allA.writer.toUint8Array(), allB.writer.toUint8Array()),
      0,
      `parked sedan export (instancing=${useInstancing}) must be deterministic`,
    );
    const allRgb = readVertexLinearRgb(allA.writer, allA.meshes);
    const allColors = toColorRgbKeys(allRgb);
    assert.ok(
      allColors.size > singleColors.size,
      `exported parked sedans (instancing=${useInstancing}) must include >1 body color (single=${singleColors.size}, all=${allColors.size})`,
    );
    assert.ok(
      hasLinearColor(allRgb, expectedTaxiLinear),
      `exported parked sedans (instancing=${useInstancing}) must include taxi-yellow body vertex color`,
    );
    if (useInstancing) {
      const taxiInstancedGroup = allA.nodes.find((node) => {
        const instExt = node.extensions?.EXT_mesh_gpu_instancing;
        if (!instExt || node.mesh === undefined) return false;
        const count = allA.writer.state.accessors[instExt.attributes.TRANSLATION]?.count ?? 0;
        if (count < 3) return false;
        const mesh = allA.meshes[node.mesh];
        return (
          mesh !== undefined &&
          hasLinearColor(readVertexLinearRgb(allA.writer, [mesh]), expectedTaxiLinear)
        );
      });
      assert.ok(
        taxiInstancedGroup,
        'instanced parked sedan export must emit a GPU-instanced group (count >= 3) with taxi-yellow COLOR_0',
      );
    }
  }
};

testVehicleAnimationAndHeadlights();
testOpenTrackEndpointReset();
testWorldPreviewStageValidation();
testMetroCrossingCompilation();
testParkedSedanColorVariationInExport();
console.log('modern living city commuters, vehicles, and world preview stage tests passed');
