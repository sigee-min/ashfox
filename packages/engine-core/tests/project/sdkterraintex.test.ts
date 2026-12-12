import assert from 'node:assert/strict';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { registerSharedTextures } from '../../../../packages/library/sdk/three/adapters/v185';
import { createTemplateCache } from '../../../../packages/library/sdk/three/core/assets';

function meshDocument(materials: readonly object[]) {
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      { primitives: materials.map((_, material) => ({ attributes: { POSITION: 0 }, material })) },
    ],
    accessors: [{ componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0, 0, 0] }],
    materials,
  };
}

function terrain(...uris: string[]) {
  const materials = uris.map((normalUri) => ({ extras: { ashfoxTerrainArray: { normalUri } } }));
  return JSON.stringify(meshDocument(materials));
}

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
  return () => loadNormal(loader, 'tiles/');
}

async function loadNormal(loader: GLTFLoader, base: string) {
  const { scene } = await loader.parseAsync(terrain('normal.png'), base);
  const mesh = scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  assert.ok(mesh.isMesh);
  const normal = mesh.material.userData.__ashfoxNormalTex;
  assert.ok(normal instanceof THREE.Texture);
  mesh.geometry.dispose();
  mesh.material.dispose();
  return normal;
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

async function verifyFailedParse(late: boolean, shared: boolean): Promise<void> {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const image = new Bitmap();
  let finish!: () => void;
  let fail!: () => void;
  let decodes = 0;
  const started = new Promise<void>((resolve) => {
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: () =>
        new Promise<Bitmap>((done) => {
          if (++decodes > 1) return done(new Bitmap());
          finish = () => done(image);
          resolve();
        }),
    });
  });
  try {
    const manager = new THREE.LoadingManager();
    const handler = new THREE.Loader();
    handler.load = (_url, _done, _progress, reject) => {
      fail = () => reject?.(new Error('bad normal'));
    };
    manager.addHandler(/^bad[.]png$/, handler);
    manager.setURLModifier((url) =>
      url.endsWith('normal.png') ? 'data:image/png;base64,AQ==' : url,
    );
    const loader = registerSharedTextures(new GLTFLoader(manager));
    const load = () => loadNormal(loader, '');
    const rejected = assert.rejects(
      loader.parseAsync(terrain('normal.png', 'bad.png'), ''),
      /bad normal/,
    );
    const survivor = shared ? load() : undefined;
    await started;
    if (!late) finish();
    await new Promise((resolve) => setImmediate(resolve));
    fail();
    await rejected;
    if (late) finish();
    await new Promise((resolve) => setImmediate(resolve));
    if (survivor) {
      const normal = await survivor;
      assert.equal(normal.image, image);
      assert.equal(image.closes, 0);
      assert.equal(await load(), normal);
      normal.dispose();
    }
    assert.equal(image.closes, 1);
    const retry = await load();
    assert.notEqual(retry.image, image);
    assert.equal(decodes, 2);
    retry.dispose();
    assert.equal(image.closes, 1);
  } finally {
    if (before) Object.defineProperty(globalThis, 'createImageBitmap', before);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
}

function texturedMesh(broken: boolean) {
  const mesh = meshDocument([{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]);
  return JSON.stringify({
    ...mesh,
    images: [{ uri: 'color.png' }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729 }],
    ...(broken && {
      accessors: [{ ...mesh.accessors[0], bufferView: 0 }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      buffers: [{ uri: 'data:application/octet-stream;base64,!', byteLength: 36 }],
    }),
  });
}

async function verifyGeometryFailure(): Promise<void> {
  const manager = new THREE.LoadingManager();
  const handler = new THREE.Loader();
  const textures: THREE.Texture[] = [];
  let disposals = 0;
  let requests = 0;
  handler.load = (_url, done) => {
    const texture = new THREE.Texture();
    texture.image = new Bitmap();
    textures.push(texture);
    texture.addEventListener('dispose', () => disposals++);
    done(texture);
  };
  manager.addHandler(/^color[.]png$/, handler);
  manager.setURLModifier((url) => {
    if (url.endsWith('color.png')) requests++;
    return url;
  });
  const loader = new GLTFLoader(manager);
  let broken = true;
  loader.loadAsync = (url) => loader.parseAsync(texturedMesh(url === 'second' && broken), '');
  const cache = createTemplateCache(loader);
  const self = Object.getOwnPropertyDescriptor(globalThis, 'self');
  Object.defineProperty(globalThis, 'self', { configurable: true, value: globalThis });
  try {
    const first = await cache.acquire('first');
    const mesh = first.scene.children[0] as THREE.Mesh<
      THREE.BufferGeometry,
      THREE.MeshStandardMaterial
    >;
    assert.ok(mesh.material.map);
    const map = mesh.material.map;
    const before = requests;
    await assert.rejects(cache.acquire('second'), /Failed to load buffer/);
    assert.ok(requests > before);
    assert.equal(textures.length, 1);
    assert.equal(mesh.material.map, textures[0]);
    assert.ok(map.image instanceof Bitmap);
    assert.equal(map.image.width, 2);
    cache.invalidate();
    assert.equal(disposals, 0);
    cache.release(first);
    assert.equal(disposals, 1);
    broken = false;
    const retry = await cache.acquire('second');
    assert.equal(textures.length, 2);
    assert.notEqual(textures[1], map);
    assert.equal(disposals, 1);
    cache.release(retry);
  } finally {
    if (self) Object.defineProperty(globalThis, 'self', self);
    else Reflect.deleteProperty(globalThis, 'self');
    cache.dispose();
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
    await verifyGeometryFailure();
    for (const late of [false, true]) {
      await verifyFailedParse(late, false);
      await verifyFailedParse(late, true);
    }
  } finally {
    if (before) Object.defineProperty(globalThis, 'ImageBitmap', before);
    else Reflect.deleteProperty(globalThis, 'ImageBitmap');
  }
}

(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(run());
