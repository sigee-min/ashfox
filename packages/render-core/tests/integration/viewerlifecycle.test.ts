import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAssetViewer } from '../../src/viewer/assetViewer';
import { poseAssetForThumbnail } from '../../src/viewer/playback';

const makeTracker = () => {
  const map = new Map<string, Set<unknown>>();
  return {
    addEventListener(type: string, fn: unknown) {
      (map.get(type) ?? map.set(type, new Set()).get(type)!).add(fn);
    },
    removeEventListener(type: string, fn: unknown) {
      map.get(type)?.delete(fn);
    },
    count: () => [...map.values()].reduce((s, set) => s + set.size, 0),
  };
};

const makeTrackedHost = (w = 640, h = 480) => {
  const events = makeTracker();
  const docEvents = makeTracker();
  const host = {
    tabIndex: 0,
    clientWidth: w,
    clientHeight: h,
    isConnected: true,
    style: {} as Record<string, string>,
    parentNode: null as unknown,
    ownerDocument: docEvents,
    getRootNode: () => docEvents,
    querySelectorAll: () => [],
    append: (c: { parentNode?: unknown }) => {
      c.parentNode = host;
    },
    prepend: (c: { parentNode?: unknown }) => {
      c.parentNode = host;
    },
    remove: () => {},
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: events.addEventListener,
    removeEventListener: events.removeEventListener,
    hasPointerCapture: () => false,
    releasePointerCapture: () => {},
  };
  return { host: host as unknown as HTMLElement, events };
};

const makeStubRenderer = (): THREE.WebGLRenderer => {
  let dpr = 1;
  const domEvents = makeTracker();
  return {
    domElement: {
      style: {},
      parentNode: null,
      remove() {
        this.parentNode = null;
      },
      setAttribute: () => {},
      removeAttribute: () => {},
      addEventListener: domEvents.addEventListener,
      removeEventListener: domEvents.removeEventListener,
    },
    outputColorSpace: THREE.SRGBColorSpace,
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    localClippingEnabled: false,
    shadowMap: { enabled: true, autoUpdate: true, type: THREE.PCFShadowMap },
    getPixelRatio: () => dpr,
    setPixelRatio: (v: number) => void (dpr = v),
    setSize: () => {},
    setClearColor: () => {},
    render: () => {},
    dispose: () => {},
  } as unknown as THREE.WebGLRenderer;
};

const makeAnimatedAsset = () => {
  const root = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshBasicMaterial());
  mesh.name = 'body';
  root.add(mesh);
  const clip = new THREE.AnimationClip('walk', 2.0, [
    new THREE.VectorKeyframeTrack('body.position', [0, 1, 2], [0, 0, 0, 0, 2, 0, 0, 0, 0]),
  ]);
  clip.userData = { ashfoxLoop: 'loop' };
  return {
    root,
    mesh,
    clip,
    dispose: () => {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    },
  };
};

const globals = [
  'window',
  'document',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'ResizeObserver',
  'IntersectionObserver',
] as const;
const saved = globals.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
const winEvents = makeTracker();
const rafs = new Map<number, FrameRequestCallback>();
let nextRaf = 1,
  roCreated = 0,
  roDisconnected = 0,
  ioCreated = 0,
  ioDisconnected = 0;
const resizeCallbacks: (() => void)[] = [];

Object.defineProperties(globalThis, {
  window: {
    configurable: true,
    value: {
      devicePixelRatio: 1,
      addEventListener: winEvents.addEventListener,
      removeEventListener: winEvents.removeEventListener,
    },
  },
  document: { configurable: true, value: { hidden: false } },
  requestAnimationFrame: {
    configurable: true,
    value: (cb: FrameRequestCallback) => {
      const id = nextRaf++;
      rafs.set(id, cb);
      return id;
    },
  },
  cancelAnimationFrame: {
    configurable: true,
    value: (id: number) => {
      rafs.delete(id);
    },
  },
  ResizeObserver: {
    configurable: true,
    value: class {
      constructor(private cb: () => void) {
        roCreated++;
      }
      observe() {
        resizeCallbacks.push(this.cb);
      }
      disconnect() {
        roDisconnected++;
      }
    },
  },
  IntersectionObserver: {
    configurable: true,
    value: class {
      constructor() {
        ioCreated++;
      }
      observe() {}
      disconnect() {
        ioDisconnected++;
      }
    },
  },
});

try {
  let sharedRenderer: unknown;
  for (let cycle = 0; cycle < 3; cycle++) {
    const reducedEvents = makeTracker();
    const { host, events: hostEvents } = makeTrackedHost(640, 480);
    let disposedA = 0,
      disposedB = 0;
    const assetA = makeAnimatedAsset();
    const assetB = makeAnimatedAsset();
    const viewer = createAssetViewer(host, {
      createRenderer: makeStubRenderer,
      reducedMotionQuery: {
        matches: false,
        addEventListener: reducedEvents.addEventListener,
        removeEventListener: reducedEvents.removeEventListener,
      },
      canHandleKey: () => false,
    });
    sharedRenderer ??= viewer.viewport.renderer;
    assert.equal(viewer.viewport.renderer, sharedRenderer);
    assert.equal(rafs.size, 1);

    viewer.commitContent({
      root: assetA.root,
      animations: [assetA.clip],
      dispose: () => {
        disposedA++;
        assetA.dispose();
      },
    });
    const isoPose = viewer.getPose();
    viewer.setCameraPreset('front', true);
    assert.notDeepEqual(isoPose.position, viewer.getPose().position);
    viewer.setPlaying(false);
    viewer.seekTime(0.5);
    assert.ok(Math.abs(assetA.mesh.position.y - 1.0) < 1e-6);

    Object.assign(host, { clientWidth: 480, clientHeight: 360 });
    resizeCallbacks.at(-1)?.();
    assert.ok(Math.abs(viewer.getPose().aspect - 480 / 360) < 1e-6);

    viewer.commitContent({
      root: assetB.root,
      animations: [assetB.clip],
      dispose: () => {
        disposedB++;
        assetB.dispose();
      },
    });
    assert.equal(disposedA, 1);
    viewer.dispose();
    viewer.dispose();
    assert.equal(disposedB, 1);
    assert.equal(rafs.size, 0);
    assert.deepEqual([winEvents.count(), hostEvents.count(), reducedEvents.count()], [0, 0, 0]);
  }
  assert.equal(roDisconnected, roCreated);
  assert.equal(ioDisconnected, ioCreated);

  const thumb = makeAnimatedAsset();
  const pose = poseAssetForThumbnail(thumb.root, [thumb.clip], 'model', 1.0);
  assert.ok(Math.abs(thumb.mesh.position.y - 2.0) < 1e-6);
  pose.dispose();
  thumb.dispose();
  console.log('render-core shared asset viewer lifecycle tests passed');
} finally {
  for (const [k, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, k, desc);
    else Reflect.deleteProperty(globalThis, k);
  }
}
