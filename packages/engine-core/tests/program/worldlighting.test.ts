import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { STD_LOOK_LIBRARY, testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  createWorldLighting,
  type AshfoxWorldNightLight,
} from '../../../library/sdk/three/adapters/v185';
import { localFixtures, mountLights } from '../../../render-core/src/mountedLights';
import { testModelWorkspace } from '../support/propbundle';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';
import { bareGrid, fixture } from '../support/trimprobe';
import { publishReadonly } from '../../src/readonlyBuffer';
import {
  computeStructureLighting,
  collectStructureLights,
} from '../../src/compiler/structure/mesh/lighting';
import type { PlayableLight } from '../../src/compiler/structure/contract';
import type { WorldStructureRef } from '../../src/compiler/world/contract';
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

const testCustomEmission = () => {
  const entry = 'assets/world.ashfox';
  const path = 'assets/hall.ashfox';
  const unit = parseWorldSource(
    `ashfox 1
world probe {
  import "./hall.ashfox" as hall;
  terrain { size = 64u; chunk_size = 64u; }
  settlement town { at = (0, 0); radius = 16; buildings { hall as home; } }
}`,
    entry,
  );
  const { files, packages, entries } = testModelWorkspace(['alley_pipes', 'village_bench']);
  const sources = new Map(files.map((file) => [file.path, file]));
  for (const [spec, source] of STD_LOOK_LIBRARY) {
    const path = virtualLibraryLogicalPath(spec);
    sources.set(path, { path, source });
  }
  for (const model of entries) {
    const source = `ashfox 1
structure hall {
  import "./${model.path.slice('assets/'.length)}" as quill_47;
  traits { tags = [hall]; }
  size = (5b, 4b, 7b);
  export design alternate {}
  palette { post = asset(quill_47, "minecraft:stone"); }
  set { at = (1b, 1b, 5b); block = post; facing = north; }
}`;
    sources.set(path, { path, source });
    const { structure } = compileDirectoryStructure(
      sources,
      path,
      evaluateStructureQuality,
      packages,
    );
    const lights = structure.playableMeta.lights;
    assert.deepEqual(
      lights.map((l) => l.kind),
      model.name === 'alley_pipes' ? ['emissive_prop'] : [],
    );
    const { structures, paths } = resolveWorldStructures(
      testStructureCatalog,
      unit,
      entry,
      (p) => sources.get(p)?.source,
      new Map(),
      undefined,
      packages,
    );
    assert.ok(paths.includes(model.path));
    assert.equal(structures.size, 2);
    for (const ref of structures.values()) assertPlacedLights(ref, lights);
  }
};

const assertPlacedLights = (ref: WorldStructureRef, lights: readonly PlayableLight[]) => {
  const placed = placements.map((p) => ({
    ...p,
    structure: ref.id,
    footprint: [ref.size[0], ref.size[2]] as const,
  }));
  const { interiorLights } = collectStructureLighting([{ name: 'town', placements: placed }], {
    [ref.id]: ref,
  });
  assert.equal(interiorLights.length, placed.length * lights.length);
  for (const [i, p] of placed.entries()) {
    for (const [j, expected] of lights.entries()) {
      const actual = interiorLights[i * lights.length + j]!;
      assert.equal(actual.id, `town/${p.alias}/${expected.id}`);
      assert.deepEqual(actual.position, placementWorldPoint(p, expected.position));
      for (const key of ['intensity', 'color', 'radius'] as const)
        assert.equal(actual[key], expected[key]);
    }
  }
};

const testBuildingEffects = () => {
  const raw = bareGrid(
    [4, 1, 1],
    ['minecraft:campfire', 'minecraft:torch', 'minecraft:lantern', 'minecraft:stone'],
  );
  raw.voxels.set([1, 2, 3, 4]);
  raw.customTags[3] = 'marker';
  const emissiveAliases = { marker: true } as const;
  const grid = { ...raw, voxels: publishReadonly(raw.voxels) };
  const lights = collectStructureLights(grid, grid.states.map(describeBlockState), emissiveAliases);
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
        hall: { id: 'hall', size: grid.size, grid, emissiveAliases },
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
      hall: { id: 'hall', size: grid.size, grid, emissiveAliases: {} },
    });
  withAllocationCount(raw.voxels.length, (count) => {
    const { lights } = computeStructureLighting(grid, blocks, {});
    assert.equal(count(), 3);
    assert.deepEqual(collectStructureLights(grid, blocks, {}), lights);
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
  testCustomEmission();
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
