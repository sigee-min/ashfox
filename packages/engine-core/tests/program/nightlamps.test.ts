import { testFixtures } from '../support/fixtures';
import { testTable } from '../support/atlas';
import assert from 'node:assert/strict';
import type { GltfMaterial, GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';

import type { PropGeometry } from '../../src/export/targets/gltf/world/worldModelProp';

import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import {
  buildScatterEmissiveMaterial,
  buildScatterMaterial,
  type InstancedWorldProp,
} from '../../src/export/targets/gltf/world/worldScatter';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { testPropModels } from '../support/propbundle';

const propModels = testPropModels();

type Box = { readonly min: readonly number[]; readonly max: readonly number[] };

const boundsOf = (...geoms: readonly (PropGeometry | undefined)[]): Box => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const g of geoms) {
    if (!g) continue;
    for (let i = 0; i < g.positions.length; i += 1) {
      min[i % 3] = Math.min(min[i % 3]!, g.positions[i]!);
      max[i % 3] = Math.max(max[i % 3]!, g.positions[i]!);
    }
  }
  return { min, max };
};

const close = (a: number, b: number, eps: number, msg: string) =>
  assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);

/** Light anchor of a fixture placed at the origin facing +Z (facingDeg 0). */
const anchorOf = (asset: string): readonly [number, number, number] => {
  const p = resolveUrbanNightLightProfile(testFixtures, asset, [0, 0, 0], 'probe');
  assert.ok(p, `${asset} has a light profile`);
  return [0, p.yOffset, p.reachM];
};

const testLampFixtures = (): void => {
  const lantern = resolvePropBundle('village_lantern', propModels);
  const lanternBox = boundsOf(lantern.solid, lantern.emissive);
  close(lanternBox.max[1]!, 3.625, 0.25, 'village_lantern stands ~3.6 m');
  const street = resolvePropBundle('modern_streetlight', propModels);
  const streetBox = boundsOf(street.solid, street.emissive);
  close(streetBox.max[1]!, 5.16, 0.25, 'modern_streetlight stands ~5.16 m');
  assert.ok(streetBox.max[1]! > 4, 'streetlight tops the traffic signal (4.0 m)');

  const lp = resolveUrbanNightLightProfile(testFixtures, 'village_lantern', [0, 0, 0], 'a')!;
  assert.deepEqual(
    [lp.yOffset, lp.radius, lp.intensity, lp.shadow, lp.fixture],
    [3.1, 15, 52, true, 'street_lamp'],
  );
  const sp = resolveUrbanNightLightProfile(testFixtures, 'modern_streetlight', [0, 0, 0], 'b')!;
  assert.deepEqual(
    [sp.yOffset, sp.radius, sp.intensity, sp.shadow, sp.fixture],
    [4.8, 14, 44, true, 'street_lamp'],
  );
  const door = resolveUrbanNightLightProfile(testFixtures, 'wall_lantern', [0, 0, 0], 'c')!;
  assert.equal(door.fixture, 'door_lantern', 'door lanterns rank below street lamps');

  // Each light sits at its lamp head, never floating above the fixture.
  for (const asset of ['village_lantern', 'wall_lantern'] as const) {
    const glow = boundsOf(
      resolvePropBundle(asset, propModels, testFixtures[asset]?.mountHeightM?.[1]).emissive,
    );
    const at = anchorOf(asset);
    for (let k = 0; k < 3; k += 1) {
      assert.ok(
        at[k]! >= glow.min[k]! - 0.15 && at[k]! <= glow.max[k]! + 0.15,
        `${asset} light inside its cage`,
      );
    }
  }
  const lens = boundsOf(street.emissive);
  const at = anchorOf('modern_streetlight');
  assert.ok(
    at[1] < lens.min[1]! + 0.25 && lens.min[1]! - at[1] < 0.35,
    'light hangs near the lens',
  );
  assert.ok(
    at[2] >= lens.min[2]! - 0.2 && at[2] <= lens.max[2]! + 0.2,
    'light under the cobra head',
  );
  assert.ok(at[1] < streetBox.max[1]!, 'no light above the streetlight');
};

const testGlowSplit = (): void => {
  for (const asset of ['village_lantern', 'modern_streetlight', 'wall_lantern'] as const) {
    const { solid, emissive } = resolvePropBundle(
      asset,
      propModels,
      testFixtures[asset]?.mountHeightM?.[1],
    );
    assert.ok((emissive?.indices.length ?? 0) > 0, `${asset} has emissive faces`);
    assert.ok(solid.indices.length > 0, `${asset} keeps opaque faces`);
    const [hx, hz] = testFixtures[asset]!.half;
    const box = boundsOf(solid, emissive);
    assert.ok(Math.max(-box.min[0]!, box.max[0]!) <= hx + 0.12, `${asset} inside its width`);
    assert.ok(Math.max(-box.min[2]!, box.max[2]!) <= hz + 0.12, `${asset} inside its depth`);
  }
  assert.equal(resolvePropBundle('village_bench', propModels).emissive, undefined);

  const solid = buildScatterMaterial();
  const emissive = buildScatterEmissiveMaterial();
  assert.equal(emissive.name, 'world_scatter_emissive');
  assert.ok(
    emissive.emissiveFactor!.every((c) => c > 0 && c <= 1),
    'core-valid emissive factor',
  );
  assert.equal(emissive.emissiveTexture!.index, solid.pbrMetallicRoughness.baseColorTexture!.index);
  const textures = (m: GltfMaterial) =>
    new Set(
      [
        m.pbrMetallicRoughness.baseColorTexture,
        m.pbrMetallicRoughness.metallicRoughnessTexture,
        m.normalTexture,
        m.emissiveTexture,
      ]
        .filter(Boolean)
        .map((t) => t!.index),
    );
  assert.deepEqual(
    [...textures(emissive)].sort(),
    [...textures(solid)].sort(),
    'zero new textures',
  );
  const glow = emissive.extras!.ashfoxLampGlow as Record<string, number>;
  assert.deepEqual(glow, { night: 2.6, golden_hour: 1.35, dawn: 0.45, noon: 0.15 });
  assert.ok(
    glow.night! > glow.golden_hour! && glow.golden_hour! > glow.dawn! && glow.dawn! > glow.noon!,
  );
};

const lamps = (n: number): readonly InstancedWorldProp[] =>
  Array.from({ length: n }, (_, i) => ({
    asset: 'village_lantern' as const,
    position: [i * 9, 0, (i % 3) * 4] as const,
    rotationY: i * 0.7,
    scale: 1,
  }));

const emit = (instances: readonly InstancedWorldProp[]) => {
  const writer = new GltfBinaryWriter();
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [{ name: 'lod0' }, { name: 'lod1' }, { name: 'lod2' }];
  const res = appendCoalescedChunkScatter(
    instances,
    'c_probe',
    writer,
    meshes,
    nodes,
    [0, 1, 2],
    {
      surface: testTable,
      solid: 7,
      emissive: 8,
    },
    propModels,
  );
  return { res, meshes, nodes };
};

const testChunkEmissiveDraw = (): void => {
  for (const count of [2, 24]) {
    const { res, meshes, nodes } = emit(lamps(count));
    const glowMeshes = meshes.filter((m) => m.primitives.some((p) => p.material === 8));
    assert.equal(glowMeshes.length, 3, `${count} lamps: one emissive draw per LOD tier`);
    assert.ok(
      meshes.every((m) => m.primitives.every((p) => p.material === 7 || p.material === 8)),
      'scatter draws only its two materials',
    );
    const glowNodes = nodes.filter((n) => (n.name ?? '').endsWith('_scatter_glow'));
    assert.equal(glowNodes.length, 3);
    if (count > 2) assert.ok(res.usesInstancing, 'dense lamps instance their opaque faces');
    assert.ok(
      glowNodes.every((n) => n.extras?.ashfoxCastShadow === false),
      'glow never shadows',
    );
    const lod0Solid = meshes.filter((m) => {
      const name = m.name ?? '';
      return (
        name === 'c_probe_lod0_scatter' || (name.startsWith('scatter_') && !name.includes('_LOD'))
      );
    }).length;
    assert.equal(res.lod0Draws, lod0Solid + 1, `${count} lamps: glow costs one LOD0 draw`);
  }
  const twice = [emit(lamps(24)), emit(lamps(24))].map((r) => JSON.stringify(r.meshes));
  assert.equal(twice[0], twice[1], 'deterministic emissive scatter');
};

testLampFixtures();
testGlowSplit();
testChunkEmissiveDraw();
console.log('nightlamps: lamp fixtures, anchors and emissive scatter verified');
