import * as THREE from 'three';
import { WORLD_FACE_EDGE as edge } from '../../../../../packages/library/sdk/spec/worldManifest';
import { LOOK_QUALITY_TIERS } from '../../../../../packages/library/sdk/spec/look';
import {
  injectAshfoxTerrainArrayShader,
  packTerrainSurfaceLayerUniforms,
  type AshfoxTerrainSurfaceClassId,
} from '../../../../../packages/library/sdk/three/adapters/v185';

const classes: readonly AshfoxTerrainSurfaceClassId[] = [
  'brick',
  'stone',
  'plaster',
  'ceramic_tile',
  'glass',
];
const layers = packTerrainSurfaceLayerUniforms(
  classes.map((surfaceClass, i) => ({
    surfaceClass,
    wet: true,
    snow: true,
    triplanar: false,
    variation: 'none',
    borderLayer: i === 0 ? 4 : -1,
    connectClass: 0,
  })),
);

const scale = 64;
const width = 12 * scale;
const height = 6 * scale;

// Bottom row reads contact masks. The upper wall is partitioned at the opening,
// including continued edges between coplanar strips.
function fixtureBuffers() {
  const positions: number[] = [],
    uv: number[] = [],
    uv1: number[] = [],
    sky: number[] = [],
    light: number[] = [],
    normals: number[] = [];
  function quad(
    x: number,
    y: number,
    w: number,
    h: number,
    layer: number,
    kinds: number[],
    exposure = 255,
    up = false,
  ) {
    const word = kinds.reduce((n, k, i) => n | (k << (i * edge.bitsPerEdge)), 0);
    for (const [u, v] of [
      [0, 0],
      [w, 0],
      [w, h],
      [0, 0],
      [w, h],
      [0, h],
    ] as const) {
      positions.push(x + u, y + v, 0);
      normals.push(0, Number(up), Number(!up));
      uv.push(u * 256, v * 256);
      uv1.push(1, layer / 255);
      sky.push(255, exposure, word & 255, word >> 8);
      light.push(0, 0, w, h);
    }
  }
  return { positions, normals, uv, uv1, sky, light, quad };
}

function fixture() {
  const { positions, normals, uv, uv1, sky, light, quad } = fixtureBuffers();
  const {
    kindConvex: c,
    kindOpen: o,
    kindMaterialChange: m,
    kindGroundContact: g,
    kindWaterContact: a,
    kindConcave: b,
  } = edge;
  for (const x of [0, 5, 7]) {
    const sides = [x === 0 ? c : 0, x === 7 ? c : 0];
    quad(x, 3, x === 5 ? 2 : 5, 1, 0, [...sides, 0, x === 5 ? o : 0]);
    quad(x, 5, x === 5 ? 2 : 5, 1, 0, [...sides, x === 5 ? m : 0, 0]);
  }
  quad(0, 4, 5, 1, 0, [c, c, 0, 0]);
  quad(7, 4, 5, 1, 0, [o, c, 0, 0]);
  quad(0, 0, 2, 3, 1, [0, 0, g, 0], 32);
  quad(2, 0, 2, 3, 2, [0, 0, a, 0], 32);
  quad(4, 0, 2, 3, 3, [0, 0, g, 0], 255, true);
  quad(6, 0, 2, 3, 3, [0, 0, g, 0]);
  quad(8, 0, 2, 3, 0, [b, 0, 0, 0]);
  quad(10, 0, 1, 3, 0, [0, 0, 0, 0], 16);
  quad(11, 0, 1, 3, 1, [0, 0, 0, 0], 16);
  return new THREE.BufferGeometry()
    .setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
    .setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
    .setAttribute('uv', new THREE.Uint16BufferAttribute(uv, 2))
    .setAttribute('uv1', new THREE.Float32BufferAttribute(uv1, 2))
    .setAttribute('_sky_edge', new THREE.Uint8BufferAttribute(sky, 4, true))
    .setAttribute('_light_st', new THREE.Uint8BufferAttribute(light, 4));
}

function checkMasks(pixels: Uint8Array) {
  const at = (x: number, y: number, channel: number) =>
    pixels[4 * (Math.floor(y * scale) * width + Math.floor(x * scale)) + channel]!;
  const expect = (x: number, y: number, channel: number, active: boolean) => {
    if (Boolean(at(x, y, channel)) !== active)
      throw new Error('Terrain pixel ' + [x, y, channel, at(x, y, channel)].join(','));
  };
  for (const x of [0.01, 4.99, 7.01, 11.99]) expect(x, 4.5, 0, true);
  for (const x of [1, 2, 3, 4, 8, 9, 10, 11]) expect(x, 4.5, 0, false);
  for (const y of [3.99, 5.01]) expect(6, y, 0, true);
  expect(5, 3.5, 0, false);
  expect(4.99, 4.5, 1, true);
  expect(7.01, 4.5, 1, false);
  expect(4.94, 4.5, 1, false);
  expect(5, 3.5, 1, false);
  for (const [x, limit] of [
    [1, 0.8],
    [3, 0.6],
    [5, 2],
  ] as const) {
    expect(x, 0.05, 2, true);
    expect(x, limit + 0.01, 2, false);
  }
  expect(7, 0.05, 2, false);
  expect(8.01, 1, 2, true);
  expect(9, 1, 2, false);
  expect(10.5, 1, 2, true);
  expect(11.5, 0.05, 2, false);
}

export function verifyTerrainPixels() {
  const renderer = new THREE.WebGLRenderer();
  renderer.setSize(width, height, false);
  const geometry = fixture();
  const base = new THREE.DataArrayTexture(
    new Uint8Array(classes.length * 4).fill(255),
    1,
    1,
    classes.length,
  );
  base.needsUpdate = true;
  const map = new THREE.DataTexture(new Uint8Array(4).fill(255), 1, 1);
  const material = new THREE.MeshPhysicalMaterial({ map });
  material.defines = { ...material.defines, USE_UV1: 1 };
  material.onBeforeCompile = (shader) => {
    injectAshfoxTerrainArrayShader(
      shader,
      {
        base,
        ormh: null,
        normal: null,
        uvScale: 1 / 256,
        emissiveLayers: [],
        surfaceLayers: layers,
        pomDepthM: classes.map(() => 0.01),
      },
      undefined,
      LOOK_QUALITY_TIERS.high,
    );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      'gl_FragColor = vec4(float(ashfoxLayerIdx == 4), ashfoxBevel.z, abs(ashfoxWeather.a), 1.0); return;',
    );
  };
  const camera = new THREE.OrthographicCamera(0, 12, 6, 0, 0.1, 10);
  camera.position.z = 2;
  try {
    const scene = new THREE.Scene().add(new THREE.Mesh(geometry, material));
    renderer.render(scene, camera);
    const gl = renderer.getContext();
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    checkMasks(pixels);
    return true;
  } finally {
    material.dispose();
    map.dispose();
    base.dispose();
    geometry.dispose();
    renderer.dispose();
  }
}

import { standardFloraCellIds } from '../../../../../packages/engine-core/src/project/directory/worldFlora';
import { floraCellUvRect } from '../../../../../packages/engine-core/src/export/targets/gltf/world/worldFloraTex';
import { requireArrayBinding } from '../../../../../scripts/tests/terrainArray';

type Rect = readonly [number, number, number, number];
type RectLookup = (u: number, v: number) => Rect | undefined;

const EPSILON = 0.00003;

const contains = ([left, top, right, bottom]: Rect, u: number, v: number): boolean =>
  u >= left - EPSILON && u <= right + EPSILON && v >= top - EPSILON && v <= bottom + EPSILON;

const floraRects = standardFloraCellIds().map(floraCellUvRect);

const terrainRect =
  (cols: number, rows: number): RectLookup =>
  (u, v) => {
    const column = Math.floor(u * cols);
    const row = Math.floor(v * rows);
    return [column / cols, row / rows, (column + 1) / cols, (row + 1) / rows];
  };

const packedTextures = (terrainRect: RectLookup): Readonly<Record<string, RectLookup>> => ({
  terrain_base: terrainRect,
  terrain_cutout: terrainRect,
  terrain_mr: terrainRect,
  terrain_normal: terrainRect,
  flora_base: (u, v) => floraRects.find((rect) => contains(rect, u, v)),
});

const verifyPackedTriangles = (
  mesh: THREE.Mesh,
  texture: THREE.Texture,
  lookup: RectLookup,
): void => {
  const attributes = ['uv', 'uv1', 'uv2', 'uv3'];
  const uv = mesh.geometry.getAttribute(attributes[texture.channel]!);
  if (!uv) throw new Error(`${mesh.name} is missing packed texture UVs`);
  const indices = mesh.geometry.index;
  const count = indices?.count ?? uv.count;
  texture.updateMatrix();
  const corners = Array.from({ length: 3 }, () => new THREE.Vector2());
  for (let offset = 0; offset < count; offset += 3) {
    for (let i = 0; i < 3; i += 1) {
      const index = indices?.getX(offset + i) ?? offset + i;
      corners[i]!.set(uv.getX(index), uv.getY(index)).applyMatrix3(texture.matrix);
    }
    const centerU = (corners[0]!.x + corners[1]!.x + corners[2]!.x) / 3;
    const centerV = (corners[0]!.y + corners[1]!.y + corners[2]!.y) / 3;
    const tile = lookup(centerU, centerV);
    if (!tile || corners.some(({ x, y }) => !contains(tile, x, y))) {
      throw new Error(`${mesh.name} triangle ${offset / 3} crosses ${texture.name} atlas tiles`);
    }
  }
};

const verifyTerrain = (mesh: THREE.Mesh, material: THREE.MeshStandardMaterial): void => {
  if (material.map?.repeat.lengthSq() !== 0) {
    throw new Error(`${mesh.name} lacks array UVs or exposes its raw atlas in the fallback`);
  }
  // Inspect hidden LOD variants too, including their real POM, aerial and CSM hook composition.
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as Parameters<THREE.Material['onBeforeCompile']>[0];
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  requireArrayBinding(shader, mesh.name);
  const compile = material.onBeforeCompile;
  material.onBeforeCompile = function (program, renderer) {
    compile.call(this, program, renderer);
    requireArrayBinding(program, mesh.name);
  };
};

/** Actual observation resident materials must compose both shader owners and the CSM uniforms. */
const verifyNpcProgram = (mesh: THREE.Mesh): void => {
  if (!mesh.castShadow || !mesh.receiveShadow) throw new Error(`${mesh.name} is not shadow-bound`);
  for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
    if (!mat.visible) continue;
    const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as Parameters<
      THREE.Material['onBeforeCompile']
    >[0];
    mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    if (
      !shader.uniforms.uBatTex ||
      !shader.vertexShader.includes('ashfoxSkinPos(position)') ||
      !shader.uniforms.uAerialFogDensity ||
      !shader.uniforms.CSM_cascades
    ) {
      throw new Error(`${mesh.name} has not chained BAT, aerial and CSM material hooks`);
    }
  }
};

function isParticleBucket(node: THREE.Mesh): boolean {
  if (node.parent?.name !== 'ashfoxWorldParticles') return false;
  if (node.castShadow)
    throw new Error(`${node.name} particle billboards must not cast bind-pose shadows`);
  return true;
}

export const auditWorldAtlas = (root: THREE.Object3D): void => {
  let grid: { cols: number; rows: number } | undefined;
  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      const array = material.userData.ashfoxTerrainArray;
      if (array && !array.rects) grid = array;
    }
  });
  if (!grid) throw new Error('Missing world atlas layout');
  const lookups = packedTextures(terrainRect(grid.cols, grid.rows));
  const terrainMaterials = new Set<THREE.Material>();
  const tiers = new Set<number>();
  let packedMeshes = 0;
  let horizon = false;
  let interiors = false;
  const lifeMeshes = new Set<string>();
  let particleBuckets = 0;
  let npcCrowds = 0;
  root.traverse((node) => {
    if (node.userData.ashfoxRole === 'interior_props') interiors = true;
    if (!(node instanceof THREE.Mesh)) return;
    if (node.userData.ashfoxRole === 'life_npc') {
      npcCrowds += 1;
      verifyNpcProgram(node);
    }
    if (isParticleBucket(node)) particleBuckets += 1;
    if (node.parent?.parent?.name === 'ashfoxWorldLife' && node.customDepthMaterial) {
      lifeMeshes.add(node.name);
      verifyNpcProgram(node);
    }
    if (node.userData.ashfoxRole === 'horizon' || node.material.name === 'world_horizon') {
      horizon = true;
    }
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      if (!(material instanceof THREE.MeshStandardMaterial)) continue;
      const array = material.userData.ashfoxTerrainArray;
      if (array?.rects) {
        // Structure sheets carry explicit shelf rectangles instead of a terrain grid.
        const rects: Rect[] = array.rects.map(([x, y, w, h]: Rect) => [x, y, x + w, y + h]);
        if (!material.map) throw new Error(`${node.name} lacks its structure atlas`);
        verifyPackedTriangles(node, material.map, (u, v) =>
          rects.find((rect) => contains(rect, u, v)),
        );
        continue;
      }
      if (array) {
        if (!node.geometry.hasAttribute('uv1'))
          throw new Error(`${node.name} lacks the array layer stream`);
        tiers.add(node.userData.ashfoxTier ?? node.parent?.userData.ashfoxTier);
        if (!terrainMaterials.has(material)) verifyTerrain(node, material);
        terrainMaterials.add(material);
        continue;
      }
      for (const texture of [material.map, material.roughnessMap, material.normalMap]) {
        const lookup = texture && lookups[texture.name];
        if (!texture || !lookup) continue;
        verifyPackedTriangles(node, texture, lookup);
        packedMeshes += 1;
      }
    }
  });
  if (!lifeMeshes.has('ashfoxWorldBirds')) {
    throw new Error('District is missing its ashfoxWorldBirds life mesh');
  }
  if (particleBuckets === 0 || particleBuckets > 8) {
    throw new Error(`District ambient particle buckets out of range (${particleBuckets})`);
  }
  if (!npcCrowds) throw new Error('District residents render no imported NPC crowd');
  if (!['chicken', 'sheep', 'cow'].some((kind) => lifeMeshes.has(`ashfoxWorldLife_${kind}`))) {
    throw new Error('District is missing its animal life meshes');
  }
  if (![0, 1, 2].every((tier) => tiers.has(tier)) || !packedMeshes || !horizon || !interiors) {
    throw new Error(
      `Incomplete District atlas audit (tiers ${[...tiers]}, packed ${packedMeshes}, horizon ${horizon}, interiors ${interiors})`,
    );
  }
};
