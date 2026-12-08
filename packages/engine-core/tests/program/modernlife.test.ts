import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
  createWorldLifeController,
  type AshfoxWorldLifeMeta,
} from '../../../../library/sdk/three/v185/worldLife';
import { validateSinglePreview } from '../../src/project/directory/previewDecl';
import { compileShowcaseWorld } from '../support/showworld';

const MODERN_LIFE: AshfoxWorldLifeMeta = {
  smoke: [],
  residents: [
    {
      id: 'commuter_1',
      trade: 'commuter',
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
  const life = createWorldLifeController(root, MODERN_LIFE);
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

  // Verify commuter carries no medieval night lantern (stride.w === 0 at night).
  const personMesh = life.group.getObjectByName('ashfoxWorldLife_person');
  assert.ok(personMesh instanceof THREE.InstancedMesh, 'commuter mesh created');
  const strideAttr = personMesh.geometry.getAttribute('aStride');
  assert.equal(strideAttr.getW(0), 0, 'modern commuter does not carry medieval lantern at night');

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
  assert.ok((life.vehicles?.length ?? 0) > 0, 'metro_crossing compiles arterial lane vehicles');
  assert.ok(
    crossing?.village?.props.some((p) => p.kind === 'parked_vehicle'),
    'metro_crossing places curbside parked vehicles',
  );
};

testVehicleAnimationAndHeadlights();
testWorldPreviewStageValidation();
testMetroCrossingCompilation();
console.log('modern living city commuters, vehicles, and world preview stage tests passed');
