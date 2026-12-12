import assert from 'node:assert/strict';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { registerSharedTextures } from '../../../../library/sdk/three/adapters/v185';

const terrain = JSON.stringify({
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
  accessors: [{ componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0, 0, 0] }],
  materials: [{ extras: { ashfoxTerrainArray: { normalUri: 'normal.png' } } }],
});

class Bitmap {
  readonly width = 2;
  readonly height = 2;
  closes = 0;
  close(): void {
    this.closes++;
  }
}

function fixture(handler?: THREE.Loader) {
  const manager = new THREE.LoadingManager();
  if (handler) manager.addHandler(/^normal\.png$/, handler);
  manager.setURLModifier((url) =>
    handler ? url.replace('tiles/', 'cdn/') : 'data:image/png;base64,AA==',
  );
  const loader = registerSharedTextures(new GLTFLoader(manager));
  return async () => {
    const { scene } = await loader.parseAsync(terrain, 'tiles/');
    const mesh = scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
    assert.ok(mesh.isMesh);
    const normal = mesh.material.userData.__ashfoxNormalTex;
    assert.ok(normal instanceof THREE.Texture);
    mesh.geometry.dispose();
    mesh.material.dispose();
    return normal;
  };
}

async function verifySharing(asTexture: boolean): Promise<void> {
  const images: Bitmap[] = [];
  const textures: THREE.Texture[] = [];
  const handler = new THREE.Loader();
  handler.load = (url, done) => {
    assert.equal(url, 'cdn/normal.png');
    const image = new Bitmap();
    images.push(image);
    const texture = new THREE.Texture();
    texture.image = image;
    textures.push(texture);
    queueMicrotask(() => done(asTexture ? texture : image));
  };
  const load = fixture(handler);
  const [a, b] = await Promise.all([load(), load()]);
  assert.equal(images.length, 1);
  assert.equal(a, b);
  assert.equal(a.image, images[0]);
  if (asTexture) assert.equal(a, textures[0]);
  else assert.ok(a.version > 0, 'bitmap must be queued for upload');
  assert.equal(a.flipY, false);
  assert.equal(a.wrapS, THREE.RepeatWrapping);
  assert.equal(a.wrapT, THREE.RepeatWrapping);
  a.dispose();
  assert.equal(images[0]!.closes, 0, 'handler owns its images');
  const next = await load();
  assert.notEqual(next, a);
  assert.equal(images.length, 2);
  next.dispose();
}

async function verifyRetry(): Promise<void> {
  const handler = new THREE.Loader();
  let calls = 0;
  handler.load = (_url, done, _progress, fail) => {
    calls++;
    if (calls === 1) return fail?.(new Error('load failed'));
    if (calls === 2) throw new Error('loader threw');
    if (calls === 3) return done({ width: 2, height: 2 });
    done(new Bitmap());
  };
  const load = fixture(handler);
  await assert.rejects(load(), /load failed/);
  await assert.rejects(load(), /loader threw/);
  await assert.rejects(load(), /Unsupported/);
  (await load()).dispose();
  assert.equal(calls, 4);
}

async function verifyImage(): Promise<void> {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'HTMLImageElement');
  class TestImage {}
  const image = new TestImage();
  Object.defineProperty(globalThis, 'HTMLImageElement', { configurable: true, value: TestImage });
  try {
    const handler = new THREE.Loader();
    handler.load = (_url, done) => done(image);
    const normal = await fixture(handler)();
    assert.equal(normal.image, image);
    assert.equal(normal.flipY, false);
    assert.ok(normal.version > 0);
    normal.dispose();
  } finally {
    if (before) Object.defineProperty(globalThis, 'HTMLImageElement', before);
    else Reflect.deleteProperty(globalThis, 'HTMLImageElement');
  }
}

async function verifyOwnedBitmap(): Promise<void> {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const image = new Bitmap();
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async (_blob: Blob, options: ImageBitmapOptions) => {
      assert.notEqual(options.imageOrientation, 'flipY');
      return image;
    },
  });
  try {
    const load = fixture();
    const [a, b] = await Promise.all([load(), load()]);
    assert.equal(a, b);
    assert.equal(a.image, image);
    assert.equal(image.closes, 0);
    a.dispose();
    b.dispose();
    assert.equal(image.closes, 1);
  } finally {
    if (before) Object.defineProperty(globalThis, 'createImageBitmap', before);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
}

async function run(): Promise<void> {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
  Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, value: Bitmap });
  try {
    await verifySharing(false);
    await verifySharing(true);
    await verifyRetry();
    await verifyOwnedBitmap();
    await verifyImage();
  } finally {
    if (before) Object.defineProperty(globalThis, 'ImageBitmap', before);
    else Reflect.deleteProperty(globalThis, 'ImageBitmap');
  }
}

(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(run());
