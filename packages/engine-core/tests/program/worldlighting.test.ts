import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createWorldLighting,
  type AshfoxWorldNightLight,
} from '../../../library/sdk/three/adapters/v185';
import { localFixtures, mountLights } from '../../../render-core/src/mountedLights';
import { bareGrid, fixture } from '../support/trimprobe';
import { publishReadonly } from '../../src/readonlyBuffer';
import {
  computeStructureLighting,
  collectStructureLights,
} from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { placementWorldPoint } from '../../src/compiler/world/footprint';
import { placedBox } from '../../src/compiler/world/lightEnclosure';
import { collectStructureLighting } from '../../src/compiler/world/worldState';
import { assertLightingRuntime, assertDistrictLighting } from '../support/worldlighting';

const placements = ([0, 90, 180, 270] as const).map((facingDeg, i) => ({
  settlement: 'town',
  structure: 'hall',
  alias: String(i),
  position: [i * 100, 10, 2] as const,
  facingDeg,
  footprint: [96, 96] as const,
  padElevation: 10,
  maxClearanceDelta: 0,
}));

const testBuildingEffects = () => {
  const raw = bareGrid([4, 1, 1], ['minecraft:campfire', 'minecraft:torch', 'minecraft:lantern']);
  raw.voxels.set([1, 2, 3, 3]);
  raw.customTags[3] = 'rune';
  const grid = { ...raw, voxels: publishReadonly(raw.voxels) };
  const lights = collectStructureLights(grid, grid.states.map(describeBlockState));
  assert.deepEqual(
    lights.map((light) => light.kind),
    ['hearth', 'torch', 'lantern', 'emissive_prop'],
  );
  const fixtures = localFixtures({ lights });
  const root = new THREE.Group();
  const lighting = createWorldLighting(root);
  const mounted: AshfoxWorldNightLight[] = [];
  lighting.addInteriorLights = (batch) => {
    mounted.push(...batch);
  };
  const effects = ({
    id,
    shadow,
    flicker,
  }: Pick<AshfoxWorldNightLight, 'id' | 'shadow' | 'flicker'>) => ({ id, shadow, flicker });
  try {
    for (const regime of ['modern_urban', 'medieval_town'] as const) {
      const { interiorLights } = collectStructureLighting([{ name: 'town', regime, placements }], {
        hall: { id: 'hall', size: grid.size, grid },
      });
      mounted.length = 0;
      for (const placement of placements) {
        const holder = new THREE.Group();
        holder.rotation.y = THREE.MathUtils.degToRad(placement.facingDeg);
        mountLights(holder, { ...placement, regime }, fixtures, root);
      }
      assert.deepEqual(mounted.map(effects), interiorLights.map(effects), regime);
      assert.deepEqual(
        mounted.slice(0, 4).map((light) => light.flicker),
        regime === 'modern_urban' ? Array(4).fill(undefined) : [0.1, 0.045, undefined, 0.045],
      );
      assert.deepEqual(
        mounted.slice(0, 4).map((light) => light.shadow),
        [true, undefined, undefined, undefined],
      );
    }
  } finally {
    lighting.dispose();
  }
};

const withAllocationCount = (volume: number, run: (count: () => number) => void) => {
  const bytes = Uint8Array,
    ints = Int32Array;
  let allocations = 0;
  const count = (args: unknown[]) => {
    if (args[0] === volume) allocations++;
  };
  try {
    globalThis.Uint8Array = new Proxy(bytes, {
      construct(target, args) {
        count(args);
        return Reflect.construct(target, args);
      },
    });
    globalThis.Int32Array = new Proxy(ints, {
      construct(target, args) {
        count(args);
        return Reflect.construct(target, args);
      },
    });
    run(() => {
      const total = allocations;
      allocations = 0;
      return total;
    });
  } finally {
    globalThis.Uint8Array = bytes;
    globalThis.Int32Array = ints;
  }
};

const testLocalLighting = () => {
  const raw = bareGrid([96, 32, 96], ['minecraft:lantern']);
  raw.voxels[0] = 1;
  raw.voxels[4] = 1;
  raw.voxels[raw.voxels.length - 1] = 1;
  const outer = { ...fixture.rooms[0]!, from: [0, 0, 0] as const, to: [10, 5, 10] as const };
  const porch = { ...outer, to: [1, 1, 1] as const, enclosed: false };
  const tie = { ...porch, from: [4, 0, 0] as const, to: [5, 1, 1] as const, enclosed: true };
  let reads = 0;
  const grid = {
    ...raw,
    voxels: publishReadonly(raw.voxels),
    interiors: fixture.interiors!,
    get rooms() {
      reads++;
      return [outer, porch, tie, { ...tie, enclosed: false }];
    },
  };
  const blocks = grid.states.map(describeBlockState);
  const collect = () =>
    collectStructureLighting([{ name: 'town', placements }], {
      hall: { id: 'hall', size: grid.size, grid },
    });
  withAllocationCount(raw.voxels.length, (count) => {
    const { lights } = computeStructureLighting(grid, blocks);
    assert.equal(count(), 3);
    assert.deepEqual(collectStructureLights(grid, blocks), lights);
    assert.ok(lights.length > 3);
    const { interiorLights } = collect();
    assert.equal(count(), 0);
    assert.equal(reads, 1);
    assert.equal(interiorLights.length, placements.length * lights.length);
    for (const [i, p] of placements.entries()) {
      const placed = interiorLights.slice(i * lights.length, (i + 1) * lights.length);
      for (const [j, light] of lights.entries()) {
        const actual = placed[j]!;
        assert.equal(actual.id, `town/${i}/${light.id}`);
        assert.deepEqual(actual.position, placementWorldPoint(p, light.position));
        for (const k of ['intensity', 'color', 'radius'] as const)
          assert.equal(actual[k], light[k]);
      }
      assert.equal(placed[0]!.enclosure, undefined);
      assert.deepEqual(
        placed[1]!.enclosure,
        placedBox(p, { from: [-44, 0, -48], to: [-42, 2, -46] }),
      );
      assert.deepEqual(
        placed[2]!.enclosure,
        placedBox(p, { from: [-48, 0, -48], to: [48, 32, 48] }),
      );
    }
  });
  assert.deepEqual(collectStructureLighting([{ name: 'town', placements }], {}).interiorLights, []);
};

// Split by district plan: each world compiles and lights its chunks in its own unit.
const run = async (): Promise<void> => {
  testBuildingEffects();
  testLocalLighting();
  assertLightingRuntime();
  await assertDistrictLighting('plaza_ring');
  console.log('world lighting plaza tests ok');
};
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
