import * as THREE from 'three';
import { WORLD_FACE_EDGE as edge } from '../../../library/sdk/spec/lightBake';
import {
  bindWorldRootPom,
  packTerrainSurfaceLayerUniforms,
} from '../../../library/sdk/three/adapters/v185';
import { registerArrayMaterials } from '../../../library/sdk/three/core/worldWaterPom';
import { packTerrainLayerEmission } from '../../../library/sdk/three/core/worldWaterMath';
import { packSurfaceResponse } from '../../../library/sdk/three/core/worldSurface';
import type { SurfaceLayer } from '../../../library/sdk/spec/surface';

type GroundLayer = SurfaceLayer & {
  readonly wet: boolean;
  readonly snow: boolean;
  readonly triplanar: boolean;
  readonly emissive?: {
    readonly rgb: readonly [number, number, number];
    readonly intensity: number;
  };
};
type Maps = Record<'base' | 'mr' | 'normal', THREE.DataArrayTexture>;

/** One RGBA texel per layer, or `size` x `size` of them, sampled without filter. */
export function texelArray(texels: readonly number[], size = 1, srgb = false) {
  const tex = new THREE.DataArrayTexture(
    new Uint8Array(texels),
    size,
    size,
    texels.length / (4 * size * size),
  );
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Registers named arrays below `root` the way a world does, and returns a material that names them.
 * `glowFrom` makes them archetype arrays; without it they are the ground.
 */
export function namedArrayMaterial(
  root: THREE.Object3D,
  layers: readonly GroundLayer[],
  { base, mr, normal }: Maps,
  glowFrom?: number,
) {
  const name = glowFrom === undefined ? 'terrain' : 'archetype';
  const emissiveLayers = layers.flatMap(({ emissive }, layer) =>
    emissive ? [{ layer, ...emissive }] : [],
  );
  registerArrayMaterials(root, name, {
    bundle: {
      pomDepthM: layers.map((layer) => layer.reliefDepthM ?? 0),
      base,
      ormh: mr,
      normal,
      uvScale: 1,
      emissiveLayers,
      response: packSurfaceResponse(layers, layers.length),
      surfaceLayers: packTerrainSurfaceLayerUniforms(layers),
    },
    defines: {
      ASHFOX_SURFACE_LAYER_CAPACITY: layers.length,
      ...(glowFrom === undefined
        ? { ASHFOX_GROUND_ARRAY: 'vec2(1.0, 0.0)' }
        : { ASHFOX_ARCHETYPE_ARRAY: glowFrom }),
    },
    surface: {
      base,
      mr,
      normal,
      uvScale: 1,
      layers,
      glowFrom: glowFrom ?? 0,
      emission: packTerrainLayerEmission(emissiveLayers, layers.length),
    },
  });
  return new THREE.MeshStandardMaterial({ userData: { ashfoxArray: name } });
}

/** Gives the vertices the layer they sample: one for all, or one each. */
export function withLayer<T extends THREE.BufferGeometry>(
  geometry: T,
  layer: number | readonly number[],
): T {
  const ids = new THREE.Uint8BufferAttribute(
    typeof layer === 'number'
      ? new Uint8Array(geometry.getAttribute('position').count).fill(layer)
      : new Uint8Array(layer),
    1,
  );
  ids.gpuType = THREE.IntType;
  geometry.setAttribute('ashfoxLayer', ids);
  return geometry;
}

/** The middle pixel of a plane of each layer: flat and tilted normals, and what the layers emit. */
export function namedArrayPixels(renderer: THREE.WebGLRenderer, layers: readonly GroundLayer[]) {
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 10);
  camera.position.z = 3;
  const gl = renderer.getContext();
  const size = renderer.getSize(new THREE.Vector2());
  const shade = (normal: number, glowFrom: number | undefined, intensity: number, lit: boolean) => {
    const maps = {
      base: texelArray([88, 88, 88, 255, 88, 88, 88, 255], 1, true),
      mr: texelArray([255, 200, 0, 255, 255, 200, 0, 255]),
      normal: texelArray([normal, 128, 255, 255, normal, 128, 255, 255]),
    };
    const root = new THREE.Group();
    const glowing = layers.map((layer, i) =>
      i === 0 || glowFrom !== undefined
        ? { ...layer, emissive: undefined }
        : { ...layer, emissive: { rgb: [1, 0, 0] as const, intensity: 0.5 } },
    );
    const material = namedArrayMaterial(root, glowing, maps, glowFrom);
    material.emissive.set(0xffffff);
    material.emissiveIntensity = intensity;
    const scene = new THREE.Scene().add(root);
    if (lit) {
      const sun = new THREE.DirectionalLight(0xffffff, 3);
      sun.position.set(2, 0, 1);
      scene.add(sun);
    }
    const out = [0, 1].map((layer) => {
      const mesh = new THREE.Mesh(withLayer(new THREE.PlaneGeometry(2, 2), layer), material);
      root.clear().add(mesh);
      bindWorldRootPom(root, root, { quality: 'high' });
      renderer.render(scene, camera);
      const px = new Uint8Array(4);
      gl.readPixels(size.x / 2, size.y / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
      return [...px.subarray(0, 3)];
    });
    for (const map of Object.values(maps)) map.dispose();
    return out;
  };
  return {
    flat: shade(128, undefined, 0, true),
    tilted: shade(220, undefined, 0, true),
    ground: shade(128, undefined, 0, false),
    glow: shade(128, 1, 1, false),
    dark: shade(128, 1, 0, false),
  };
}

const classes = [
  ['brick', 'grime', 0.1],
  ['stone', 'moss', 0.13],
  ['plaster', 'damp', -0.22],
  ['ceramic_tile', 'dust', 0.12],
  ['glass', 'none', 0],
] as const;
const layers: readonly GroundLayer[] = classes.map(([id, weatheringClass, roughness], i) => ({
  reliefDepthM: 0.01,
  family: {
    id,
    f0: 0.04,
    clearcoat: 0,
    clearcoatRoughness: 0.8,
    microRoughnessAmp: 0.1,
    foliage: false,
    weatheringClass,
    response: [0, 0, 0, roughness],
  },
  wet: true,
  snow: true,
  triplanar: false,
  variation: 'none',
  borderLayer: i === 0 ? 4 : -1,
  connectClass: 0,
}));

const scale = 64;
const width = 12 * scale;
const height = 6 * scale;

// Bottom row reads contact masks. The upper wall is partitioned at the opening,
// including continued edges between coplanar strips.
function fixtureBuffers() {
  const positions: number[] = [],
    uv: number[] = [],
    layerIds: number[] = [],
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
    skyAccess = 255,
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
      uv.push(u, v);
      layerIds.push(layer);
      sky.push(skyAccess, 255, word & 255, word >> 8);
      light.push(0, 0, w, h);
    }
  }
  return { positions, normals, uv, layerIds, sky, light, quad };
}

function fixture() {
  const { positions, normals, uv, layerIds, sky, light, quad } = fixtureBuffers();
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
  return withLayer(
    new THREE.BufferGeometry()
      .setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
      .setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
      .setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2))
      .setAttribute('_sky_edge', new THREE.Uint8BufferAttribute(sky, 4, true))
      .setAttribute('_light_st', new THREE.Uint8BufferAttribute(light, 4)),
    layerIds,
  );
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
  const plain = classes.flatMap(() => [255, 255, 255, 255]);
  const maps = { base: texelArray(plain), mr: texelArray(plain), normal: texelArray(plain) };
  const scene = new THREE.Scene();
  const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(
    geometry,
    namedArrayMaterial(scene, layers, maps),
  );
  scene.add(mesh);
  bindWorldRootPom(scene, scene, { quality: 'high' });
  const { material } = mesh;
  const compile = material.onBeforeCompile;
  material.onBeforeCompile = (shader, owner) => {
    compile.call(material, shader, owner);
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      'gl_FragColor = vec4(float(ashfoxLayerIdx == 4), ashfoxBevel.z, abs(ashfoxWeather.a), 1.0); return;',
    );
  };
  const camera = new THREE.OrthographicCamera(0, 12, 6, 0, 0.1, 10);
  camera.position.z = 2;
  try {
    renderer.render(scene, camera);
    const gl = renderer.getContext();
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    checkMasks(pixels);
    return true;
  } finally {
    material.dispose();
    for (const map of Object.values(maps)) map.dispose();
    geometry.dispose();
    renderer.dispose();
  }
}
