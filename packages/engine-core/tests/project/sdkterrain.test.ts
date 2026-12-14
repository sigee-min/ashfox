import { POM_BOUNDS_ATTRIBUTE } from '../../../library/sdk/spec/surface';
import { bindThreeAdapter, threeAdapter } from '../../../library/sdk/three/core/adapter';
import { WORLD_WATER_TUNING } from '../../../library/sdk/spec/water';

import { resolveAshfoxTerrainArray } from '../../../library/sdk/three/core/worldWaterPom';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import { updateWorldPomQuality } from '../../../library/sdk/three/core/worldPomTier';
import { bindWorldRootPom } from '../../../../packages/library/sdk/three/adapters/v185';
import {
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../../packages/library/sdk/three/core/worldFlora';
import { requireArrayBinding } from '../../../../scripts/tests/terrainArray';

const terrainArray = {
  cols: 2,
  rows: 1,
  tilePx: 1,
  layerCount: 2,
  uvScale: 1,
  pomDepthM: [0.03, 0.03],
};

function makeTerrainAtlas(): THREE.DataTexture {
  const atlas = new THREE.DataTexture(new Uint8Array(2 * 4).fill(128), 2, 1);
  atlas.repeat.set(0, 0);
  return atlas;
}

for (const quality of Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[]) {
  const world = new THREE.Group();
  const atlas = makeTerrainAtlas();
  const geometry = new THREE.PlaneGeometry();
  const authored = new THREE.MeshPhysicalMaterial({
    name: 'world_terrain',
    map: atlas,
    clearcoat: 0.8,
    ior: 1.8,
    specularIntensity: 0.35,
  });
  const chunks = ['c_2_2', 'c_3_2'].map((name) => {
    const chunk = new THREE.LOD();
    for (const lod of [0, 1, 2]) {
      const material =
        name === 'c_3_2' && lod === 0
          ? authored
          : new THREE.MeshStandardMaterial({ name: 'world_terrain', map: atlas });
      material.userData.ashfoxTerrainArray = terrainArray;
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `${name}_LOD${lod}`;
      mesh.userData.ashfoxTier = lod;
      mesh.visible = lod === 0;
      chunk.addLevel(mesh, lod * 32);
    }
    bindWorldRootPom(chunk, world, { quality });
    deduplicateWorldMaterials(chunk, world);
    world.add(chunk);
    return chunk;
  });

  for (const chunk of chunks) {
    for (const { object } of chunk.levels) {
      assert.ok(object instanceof THREE.Mesh);
      assert.ok(object.material instanceof THREE.MeshPhysicalMaterial);
      assert.equal(object.material.clearcoat, 0);
      assert.ok(object.material.defines && Object.hasOwn(object.material.defines, 'PHYSICAL'));
      if (object.name === 'c_3_2_LOD0') {
        assert.equal(object.material, authored);
        assert.equal(object.material.ior, 1.8);
        assert.equal(object.material.specularIntensity, 0.35);
      }
      const shader = {
        ...THREE.ShaderLib.physical,
        uniforms: {},
      } as THREE.WebGLProgramParametersWithUniforms;
      object.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      requireArrayBinding(shader, `${object.name} (${quality})`);
      assert.match(
        shader.fragmentShader,
        /#include <lights_physical_fragment>\s+\/\/[^\n]+\nif \(ashfoxVaries\) \{[\s\S]*?material\.specularF90 = 1\.0;[\s\S]*?\n\}/,
      );
    }
  }
}

for (const [first, second] of [
  [0, 1],
  [1, 0],
] as const) {
  const world = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const params = { name: 'world_terrain', map: makeTerrainAtlas() };
  const transmission = 0.65;
  const materials = [
    new THREE.MeshStandardMaterial(params),
    new THREE.MeshPhysicalMaterial({ ...params, transmission }),
  ] as const;

  const order = first === 0 ? 'standard first' : 'authored first';
  for (const index of [first, second]) {
    const material = materials[index];
    material.userData.ashfoxTerrainArray = terrainArray;
    const mesh = new THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>(
      geometry,
      material,
    );
    mesh.name = `c_${index}_0_LOD0`;
    mesh.userData.ashfoxTier = 0;
    const chunk = new THREE.LOD().addLevel(mesh, 0);

    bindWorldRootPom(chunk, world);
    const upgraded = mesh.material;
    assert.ok(upgraded instanceof THREE.MeshPhysicalMaterial);
    if (index === 1) assert.equal(upgraded, materials[1]);
    deduplicateWorldMaterials(chunk, world);
    world.add(chunk);

    assert.ok(mesh.material === upgraded, `${mesh.name} must retain its material (${order})`);
    assert.equal(upgraded.transmission, index === 0 ? 0 : transmission, order);
  }
}

{
  const world = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const bitmap = {
    width: 1,
    height: 1,
    close() {
      this.width = 0;
      this.height = 0;
    },
  };
  const original = new THREE.Texture(bitmap);
  original.offset.set(0.25, 0.5);
  const duplicate = original.clone();
  assert.notEqual(duplicate, original);
  assert.equal(duplicate.source, original.source);

  let disposed = 0;
  duplicate.addEventListener('dispose', () => disposed++);
  const first = new THREE.MeshPhysicalMaterial({
    name: 'glass',
    transmission: 1,
    transmissionMap: original,
  });
  const second = first.clone();
  second.transmissionMap = duplicate;
  for (const material of [first, second]) {
    const chunk = new THREE.Mesh(geometry, material);
    deduplicateWorldMaterials(chunk, world);
    world.add(chunk);
    assert.equal(chunk.material, first);
  }

  assert.equal(disposed, 1);
  const uploads: THREE.Texture[] = [];
  const renderer = {
    initTexture(texture: THREE.Texture) {
      assert.equal(texture.image, bitmap);
      assert.equal(bitmap.width, 1, 'the shared bitmap must remain open for upload');
      assert.equal(bitmap.height, 1);
      uploads.push(texture);
    },
  } as THREE.WebGLRenderer;
  initPartTextures(world, renderer, world);
  assert.deepEqual(uploads, [original]);
}

{
  const atlas = makeTerrainAtlas();
  const material = new THREE.MeshPhysicalMaterial({ map: atlas, roughnessMap: atlas });
  material.userData.ashfoxTerrainArray = terrainArray;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), material);
  bindWorldRootPom(mesh, mesh, { quality: 'mobile' });
  const original = material.customProgramCacheKey();
  for (const tier of ['high', 'mobile'] as const) {
    updateWorldPomQuality(mesh, tier);
    assert.equal(material.customProgramCacheKey() === original, tier === 'mobile');
    const shader = {
      ...THREE.ShaderLib.physical,
      uniforms: {},
    } as THREE.WebGLProgramParametersWithUniforms;
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    assert.ok(
      shader.fragmentShader.includes(
        '#define ASHFOX_POM_STEPS ' + LOOK_QUALITY_TIERS[tier].pomSteps + '\n',
      ),
    );
  }
  material.dispose();
  const version = material.version;
  updateWorldPomQuality(mesh, 'high');
  assert.equal(material.version, version);
  for (const texture of mesh.userData.__ashfoxArrCache.values()) texture.dispose();
  mesh.geometry.dispose();
  atlas.dispose();
}

function terrainShader(material: THREE.Material) {
  const shader = {
    ...THREE.ShaderLib.physical,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
}

function terrainMesh() {
  const atlas = makeTerrainAtlas();
  const material = new THREE.MeshPhysicalMaterial({ map: atlas, roughnessMap: atlas });
  material.userData.ashfoxTerrainArray = terrainArray;
  return new THREE.Mesh(new THREE.PlaneGeometry(), material);
}

// #2075 Validate every map before reading even the first pixel or creating an array.
{
  let reads = 0;
  let allocations = 0;
  const image = {
    width: 2,
    height: 1,
    get data() {
      reads++;
      return new Uint8Array(8);
    },
  };
  const mesh = terrainMesh();
  const { material } = mesh;
  material.map!.image = image;
  const OriginalBytes = Uint8Array;
  try {
    globalThis.Uint8Array = new Proxy(OriginalBytes, {
      construct(target, args) {
        allocations++;
        return Reflect.construct(target, args);
      },
    });
    for (const invalid of [
      { tilePx: 2 },
      { tilePx: 0 },
      { cols: 1 },
      { rows: 0 },
      { cols: 1.5 },
      { rows: 2 },
      { tilePx: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      material.userData.ashfoxTerrainArray = { ...terrainArray, ...invalid };
      assert.throws(() => resolveAshfoxTerrainArray(material), /atlas dimensions/);
    }
    material.userData.ashfoxTerrainArray = terrainArray;
    image.width = 4097;
    image.height = 4096;
    assert.throws(() => resolveAshfoxTerrainArray(material), /atlas dimensions/);
    image.width = 2;
    image.height = 1;
    material.normalMap = new THREE.DataTexture(new OriginalBytes(4), 1, 1);
    assert.throws(() => resolveAshfoxTerrainArray(material), /atlas dimensions/);
    assert.equal(reads, 0);
    assert.equal(allocations, 0);
    material.normalMap.dispose();
    material.normalMap = null;
    material.roughnessMap = null;
    material.map = new THREE.DataTexture(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), 2, 1);
    allocations = 0;
    const bundle = resolveAshfoxTerrainArray(material)!;
    assert.equal(allocations, 1);
    assert.deepEqual(bundle.base.image.data, OriginalBytes.of(1, 2, 3, 4, 5, 6, 7, 8));
    bundle.base.dispose();
    material.map = new THREE.DataTexture(new Uint8Array(7), 2, 1);
    assert.throws(() => resolveAshfoxTerrainArray(material, mesh), /Truncated/);
  } finally {
    globalThis.Uint8Array = OriginalBytes;
    material.dispose();
    mesh.geometry.dispose();
  }
}

// #2076 Count every slot read, including reads from intermediate replacement arrays.
for (const count of [16, 32]) {
  const atlas = makeTerrainAtlas();
  let disposals = 0;
  const sources = Array.from({ length: count }, () => {
    const mat = new THREE.MeshStandardMaterial({ map: atlas });
    mat.userData.ashfoxTerrainArray = terrainArray;
    mat.addEventListener('dispose', () => disposals++);
    return mat;
  });
  const excluded = new THREE.MeshBasicMaterial();
  let visits = 0;
  let writes = 0;
  const observe = (items: THREE.Material[]) =>
    new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === 'string' && Number.isInteger(Number(key))) visits++;
        return Reflect.get(target, key, receiver);
      },
    });
  let slots = observe([...sources, excluded, sources[0]!]);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), slots);
  Object.defineProperty(mesh, 'material', {
    get: () => slots,
    set: (next: THREE.Material[]) => {
      writes++;
      slots = observe(next);
    },
  });
  const shared = new THREE.Mesh(mesh.geometry, sources[0]!);
  const horizon = new THREE.Mesh(mesh.geometry, sources[1]!);
  horizon.userData.ashfoxRole = 'horizon';
  mesh.add(shared, horizon);
  bindWorldRootPom(mesh);
  assert.equal(writes, 1);
  assert.ok(visits <= 3 * slots.length);
  assert.equal(disposals, count - 1);
  assert.equal(slots[count], excluded);
  assert.equal(slots[0], slots.at(-1));
  assert.equal(shared.material, slots[0]);
  assert.equal(horizon.material, sources[1]);
  assert.equal(new Set(slots.slice(0, count)).size, count);
  for (const mat of new Set(slots)) mat.dispose();
  horizon.material.dispose();
  atlas.dispose();
  mesh.geometry.dispose();
}

// #2078 Same-tier and cross-tier refreshes keep the atlas and update already linked uniforms.
{
  const original = threeAdapter();
  let constructions = 0;
  bindThreeAdapter({
    ...original,
    materialHooks: {
      ...original.materialHooks,
      createArrayTexture(...args) {
        constructions++;
        return original.materialHooks.createArrayTexture(...args);
      },
    },
  });
  try {
    const mesh = terrainMesh();
    const { material } = mesh;
    const sun = { value: 0.8 };
    bindWorldRootPom(mesh, mesh, { quality: 'high', sunElevation: sun });
    const initial = terrainShader(material);
    const cache = mesh.userData.__ashfoxArrCache as Map<string, THREE.DataArrayTexture>;
    const arrays = [...cache.values()];
    assert.equal(arrays.length, 2);
    for (const quality of ['high', 'balanced'] as const) {
      const version = material.version;
      const next = { value: 0.2 };
      const waterTuning = {
        ...WORLD_WATER_TUNING,
        pomFadeStartM: quality === 'high' ? 4 : 8,
        pomFadeEndM: 16,
      };
      bindWorldRootPom(mesh, mesh, { quality, sunElevation: next, waterTuning });
      if (quality === 'high') assert.equal(material.version, version);
      next.value = 0.45;
      sun.value = 0;
      for (const shader of [initial, terrainShader(material)]) {
        assert.equal(shader.uniforms.uAshfoxSunElevation!.value, next.value);
        assert.equal(shader.uniforms.uAshfoxPomFadeStart!.value, waterTuning.pomFadeStartM);
        assert.equal(shader.uniforms.uAshfoxPomFadeEnd!.value, 16);
        assert.equal(shader.uniforms.uAshfoxTerrainBaseArr!.value, arrays[0]);
        assert.equal(shader.uniforms.uAshfoxTerrainOrmhArr!.value, arrays[1]);
      }
      assert.equal(cache.size, 2);
      assert.equal(constructions, 2);
    }
    for (const array of arrays) array.dispose();
    material.dispose();
    mesh.geometry.dispose();
  } finally {
    bindThreeAdapter(original);
  }
}

// #2079 The shader header and key distinguish the same cutoff changes in either order.
for (const cutoffs of [
  [120, 73.5],
  [73.5, 120],
]) {
  const mesh = terrainMesh();
  const { material } = mesh;
  bindWorldRootPom(mesh);
  const defaultKey = material.customProgramCacheKey();
  for (const pomMidTierMaxM of cutoffs) {
    const waterTuning = { ...WORLD_WATER_TUNING, pomMidTierMaxM, pomFadeStartM: 8 };
    bindWorldRootPom(mesh, mesh, { waterTuning });
    assert.equal(
      material.customProgramCacheKey() === defaultKey,
      pomMidTierMaxM === WORLD_WATER_TUNING.pomMidTierMaxM,
    );
    const literal = Number.isInteger(pomMidTierMaxM)
      ? pomMidTierMaxM + '.0'
      : String(pomMidTierMaxM);
    assert.ok(
      terrainShader(material).fragmentShader.includes(
        '#define ASHFOX_POM_MID_TIER_MAX_M ' + literal + '\n',
      ),
    );
  }
  material.dispose();
  mesh.geometry.dispose();
}

// #2077 Mobile has no relief hook, but deduplication must preserve future atlas bindings.
for (const reverse of [false, true]) {
  const roughnessMap = makeTerrainAtlas();
  const shared = new THREE.MeshStandardMaterial({ name: 'stone', roughnessMap });
  shared.userData.pomDepthM = 0.03;
  const bounds = new THREE.PlaneGeometry();
  bounds.setAttribute(
    POM_BOUNDS_ATTRIBUTE.toLowerCase(),
    new THREE.Uint16BufferAttribute(new Uint16Array(16), 4, true),
  );
  const bounded = new THREE.Mesh(bounds, shared);
  const unbounded = new THREE.Mesh(new THREE.PlaneGeometry(), shared);
  const flat = new THREE.Mesh(
    bounds,
    new THREE.MeshStandardMaterial({ name: 'stone', roughnessMap }),
  );
  const shallow = new THREE.Mesh(bounds, shared.clone());
  shallow.material.userData.pomDepthM = 0.01;
  const meshes = [bounded, unbounded, shallow, flat];
  const chunk = new THREE.Group().add(...(reverse ? meshes.reverse() : meshes));
  const world = new THREE.Group().add(chunk);
  bindWorldRootPom(chunk, world, { quality: 'mobile' });
  deduplicateWorldMaterials(chunk, world);
  for (const mesh of meshes)
    assert.equal(terrainShader(mesh.material).uniforms.uAshfoxAtlasDepth, undefined);
  updateWorldPomQuality(world, 'high');
  assert.equal(terrainShader(bounded.material).uniforms.uAshfoxAtlasDepth?.value, 0.03);
  assert.equal(terrainShader(unbounded.material).uniforms.uAshfoxAtlasDepth, undefined);
  assert.equal(terrainShader(flat.material).uniforms.uAshfoxAtlasDepth, undefined);
  assert.equal(terrainShader(shallow.material).uniforms.uAshfoxAtlasDepth?.value, 0.01);
  for (const mesh of meshes) mesh.material.dispose();
  bounds.dispose();
  unbounded.geometry.dispose();
  roughnessMap.dispose();
}

// Different glTF samplers can share one image. Only the last user can close it.
for (const shared of [true, false]) {
  const world = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const terrain = (map: THREE.Texture) => {
    const material = new THREE.MeshPhysicalMaterial({ name: 'world_terrain', map });
    material.userData.ashfoxTerrainArray = terrainArray;
    return new THREE.Mesh(geometry, material);
  };
  bindWorldRootPom(terrain(makeTerrainAtlas()), world);
  const duplicate = makeTerrainAtlas();
  let closes = 0;
  let releases = 0;
  Object.assign(duplicate.image, { close: () => closes++ });
  duplicate.addEventListener('dispose', () => releases++);
  const leaf = new THREE.MeshStandardMaterial({
    name: 'world_leaf_block',
    map: shared ? duplicate.clone() : makeTerrainAtlas(),
  });
  const chunk = new THREE.Group().add(terrain(duplicate), new THREE.Mesh(geometry, leaf));
  bindWorldRootPom(chunk, world);
  assert.equal(releases, 1);
  assert.equal(closes, shared ? 0 : 1);
}
