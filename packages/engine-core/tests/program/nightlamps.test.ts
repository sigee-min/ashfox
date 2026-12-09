import assert from 'node:assert/strict';
import type { GltfMaterial, GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';
import { WORLD_PROP_CATALOG } from '../../src/compiler/world/village/propCatalog';
import type { PropGeometry } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import {
  buildScatterEmissiveMaterial,
  buildScatterMaterial,
  type InstancedWorldProp,
} from '../../src/export/targets/gltf/world/worldScatter';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';

type Box = { readonly min: readonly number[]; readonly max: readonly number[] };

const boundsOf = (...geoms: readonly PropGeometry[]): Box => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const g of geoms) {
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
  const p = resolveUrbanNightLightProfile(asset, '', [0, 0, 0], 'probe');
  assert.ok(p, `${asset} has a light profile`);
  return [0, p.yOffset, p.reachM];
};

const testLampFixtures = (): void => {
  const lantern = buildProceduralPropBundle('village_lantern');
  const lanternBox = boundsOf(lantern.trunk, lantern.glow);
  close(lanternBox.max[1]!, 3.625, 1e-6, 'village_lantern stands ~3.6 m');
  const street = buildProceduralPropBundle('modern_streetlight');
  const streetBox = boundsOf(street.trunk, street.glow);
  close(streetBox.max[1]!, 5.16, 1e-6, 'modern_streetlight stands ~5.16 m');
  assert.ok(streetBox.max[1]! > 4, 'streetlight tops the traffic signal (4.0 m)');

  const lp = resolveUrbanNightLightProfile('village_lantern', 'lantern', [0, 0, 0], 'a')!;
  assert.deepEqual(
    [lp.yOffset, lp.radius, lp.intensity, lp.shadow, lp.fixture],
    [3.1, 15, 52, true, 'street_lamp'],
  );
  const sp = resolveUrbanNightLightProfile('modern_streetlight', 'lantern', [0, 0, 0], 'b')!;
  assert.deepEqual(
    [sp.yOffset, sp.radius, sp.intensity, sp.shadow, sp.fixture],
    [4.8, 14, 44, true, 'street_lamp'],
  );
  const door = resolveUrbanNightLightProfile('wall_lantern', 'lantern', [0, 0, 0], 'c')!;
  assert.equal(door.fixture, 'door_lantern', 'door lanterns rank below street lamps');

  // Each light sits at its lamp head, never floating above the fixture.
  for (const asset of ['village_lantern', 'wall_lantern'] as const) {
    const glow = boundsOf(buildProceduralPropBundle(asset).glow);
    const at = anchorOf(asset);
    for (let k = 0; k < 3; k += 1) {
      assert.ok(at[k]! >= glow.min[k]! && at[k]! <= glow.max[k]!, `${asset} light inside its cage`);
    }
  }
  const lens = boundsOf(street.glow);
  const at = anchorOf('modern_streetlight');
  assert.ok(at[1] < lens.min[1]! && lens.min[1]! - at[1] < 0.2, 'light hangs just under the lens');
  assert.ok(at[2] >= lens.min[2]! && at[2] <= lens.max[2]!, 'light under the cobra head');
  assert.ok(at[1] < streetBox.max[1]!, 'no light above the streetlight');
};

const testGlowSplit = (): void => {
  for (const asset of ['village_lantern', 'modern_streetlight', 'wall_lantern'] as const) {
    const { trunk, glow } = buildProceduralPropBundle(asset);
    assert.ok(glow.indices.length > 0, `${asset} has emissive faces`);
    assert.ok(trunk.indices.length > 0, `${asset} keeps opaque faces`);
    const [hx, hz] = WORLD_PROP_CATALOG[asset].half;
    const box = boundsOf(trunk, glow);
    assert.ok(Math.max(-box.min[0]!, box.max[0]!) <= hx + 0.06, `${asset} inside its width`);
    assert.ok(Math.max(-box.min[2]!, box.max[2]!) <= hz + 0.06, `${asset} inside its depth`);
  }
  assert.equal(buildProceduralPropBundle('village_bench').glow.indices.length, 0);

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
  const res = appendCoalescedChunkScatter(instances, 'c_probe', writer, meshes, nodes, [0, 1, 2], {
    solid: 7,
    emissive: 8,
  });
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
