import * as THREE from 'three';
import { WORLD_FACE_EDGE as edge } from '../../../../../packages/library/sdk/spec/lightBake';
import { LOOK_QUALITY_TIERS } from '../../../../../packages/library/sdk/spec/look';
import {
  injectAshfoxTerrainArrayShader,
  packTerrainSurfaceLayerUniforms,
} from '../../../../../packages/library/sdk/three/adapters/v185';

const classes = [
  ['brick', 'grime', 0.1],
  ['stone', 'moss', 0.13],
  ['plaster', 'damp', -0.22],
  ['ceramic_tile', 'dust', 0.12],
  ['glass', 'none', 0],
] as const;
const layers = packTerrainSurfaceLayerUniforms(
  classes.map(([id, weatheringClass, roughness], i) => ({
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
      uv.push(u * 256, v * 256);
      uv1.push(1, layer / 255);
      sky.push(skyAccess, 255, word & 255, word >> 8);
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
