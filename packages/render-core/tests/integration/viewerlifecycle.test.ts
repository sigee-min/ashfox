import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createAssetViewer } from '../../src/viewer/assetViewer';
import { poseAssetForThumbnail } from '../../src/viewer/playback';

interface ListenerTracker {
  readonly addEventListener: (type: string, fn: unknown) => void;
  readonly removeEventListener: (type: string, fn: unknown) => void;
  readonly count: (type?: string) => number;
}

const makeListenerTracker = (): ListenerTracker => {
  const map = new Map<string, Set<unknown>>();
  return {
    addEventListener(type, fn) {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    count(type) {
      if (type !== undefined) return map.get(type)?.size ?? 0;
      let total = 0;
      for (const set of map.values()) total += set.size;
      return total;
    },
  };
};

const makeTrackedHost = (w = 640, h = 480) => {
  const events = makeListenerTracker();
  const docEvents = makeListenerTracker();
  const children: unknown[] = [];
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
      children.push(c);
    },
    prepend: (c: { parentNode?: unknown }) => {
      c.parentNode = host;
      children.unshift(c);
    },
    remove: () => {},
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: events.addEventListener,
    removeEventListener: events.removeEventListener,
    hasPointerCapture: () => false,
    releasePointerCapture: () => {},
  };
  return { host: host as unknown as HTMLElement, events, docEvents, children };
};

const makeStubRenderer = (): THREE.WebGLRenderer => {
  let dpr = 1;
  const domEvents = makeListenerTracker();
  const domElement = {
    style: {} as Record<string, string>,
    parentNode: null as { children?: unknown[] } | null,
    remove() {
      this.parentNode = null;
    },
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: domEvents.addEventListener,
    removeEventListener: domEvents.removeEventListener,
  };
  return {
    domElement,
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
  const dispose = () => {
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  };
  return { root, mesh, clip, dispose };
};

const run = (): void => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const prevCaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  const prevRO = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  const prevIO = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');

  const winEvents = makeListenerTracker();
  const rafs = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  let roCreated = 0;
  let roDisconnected = 0;
  let ioCreated = 0;
  let ioDisconnected = 0;
  const resizeCallbacks: (() => void)[] = [];

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      devicePixelRatio: 1,
      addEventListener: winEvents.addEventListener,
      removeEventListener: winEvents.removeEventListener,
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { hidden: false },
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (cb: FrameRequestCallback) => {
      const id = nextRaf++;
      rafs.set(id, cb);
      return id;
    },
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: (id: number) => {
      rafs.delete(id);
    },
  });
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        roCreated += 1;
      }
      observe() {
        resizeCallbacks.push(this.cb);
      }
      disconnect() {
        roDisconnected += 1;
      }
    },
  });
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    value: class {
      constructor() {
        ioCreated += 1;
      }
      observe() {}
      disconnect() {
        ioDisconnected += 1;
      }
    },
  });

  let sharedRenderer: unknown;
  try {
    // 1. Repeated mount, switch, resize, deterministic pose/seek, and dispose leak zero listeners/rAFs/GPU resources.
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const reducedEvents = makeListenerTracker();
      const reducedQuery = {
        matches: false,
        addEventListener: reducedEvents.addEventListener,
        removeEventListener: reducedEvents.removeEventListener,
      };
      const { host, events: hostEvents } = makeTrackedHost(640, 480);
      let disposedA = 0;
      let disposedB = 0;
      const assetA = makeAnimatedAsset();
      const assetB = makeAnimatedAsset();

      const viewer = createAssetViewer(host, {
        createRenderer: makeStubRenderer,
        reducedMotionQuery: reducedQuery,
        canHandleKey: () => false,
      });
      sharedRenderer ??= viewer.viewport.renderer;
      assert.equal(viewer.viewport.renderer, sharedRenderer, 'single shared WebGL context');
      assert.equal(rafs.size, 1, 'single rAF scheduler active while mounted');

      viewer.commitContent({
        root: assetA.root,
        animations: [assetA.clip],
        dispose: () => {
          disposedA += 1;
          assetA.dispose();
        },
      });
      const isoPose = viewer.getPose();
      viewer.setCameraPreset('front', true);
      const frontPose = viewer.getPose();
      assert.notDeepEqual(
        isoPose.position,
        frontPose.position,
        'preset updates pose deterministically',
      );

      viewer.setPlaying(false);
      viewer.seekTime(0.5);
      assert.equal(viewer.playback.getState().playing, false);
      assert.ok(Math.abs(viewer.playback.getState().time - 0.5) < 1e-6);
      assert.ok(Math.abs(assetA.mesh.position.y - 1.0) < 1e-6, 'seekTime poses mesh accurately');

      // Resize observer updates camera aspect cleanly.
      (host as unknown as { clientWidth: number; clientHeight: number }).clientWidth = 480;
      (host as unknown as { clientWidth: number; clientHeight: number }).clientHeight = 360;
      resizeCallbacks.at(-1)?.();
      assert.ok(Math.abs(viewer.getPose().aspect - 480 / 360) < 1e-6, 'resize updates aspect');

      // Switch to assetB disposes assetA cleanly.
      viewer.commitContent({
        root: assetB.root,
        animations: [assetB.clip],
        dispose: () => {
          disposedB += 1;
          assetB.dispose();
        },
      });
      assert.equal(disposedA, 1, 'switch disposes previous asset');
      assert.equal(disposedB, 0, 'new asset stays live');

      // Dispose is idempotent and leaves zero orphan rAFs or listeners.
      viewer.dispose();
      viewer.dispose();
      assert.equal(disposedB, 1, 'dispose frees active asset once');
      assert.equal(rafs.size, 0, 'dispose cancels rAF scheduler (zero orphan frames)');
      assert.equal(winEvents.count(), 0, 'zero leaked window listeners');
      assert.equal(hostEvents.count(), 0, 'zero leaked host listeners');
      assert.equal(reducedEvents.count(), 0, 'zero leaked reduced-motion listeners');
    }
    assert.equal(roDisconnected, roCreated, 'every ResizeObserver disconnected');
    assert.equal(ioDisconnected, ioCreated, 'every IntersectionObserver disconnected');

    // 2. Thumbnail pose helper uses canonical playback controller and disposes cleanly.
    const thumbAsset = makeAnimatedAsset();
    const pose = poseAssetForThumbnail(thumbAsset.root, [thumbAsset.clip], 'model', 1.0);
    assert.ok(
      Math.abs(thumbAsset.mesh.position.y - 2.0) < 1e-6,
      'thumbnail pose evaluates at peakTimeSec',
    );
    pose.dispose();
    thumbAsset.dispose();

    console.log('render-core shared asset viewer lifecycle tests passed');
  } finally {
    const restore = (name: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    };
    restore('window', prevWindow);
    restore('document', prevDoc);
    restore('requestAnimationFrame', prevRaf);
    restore('cancelAnimationFrame', prevCaf);
    restore('ResizeObserver', prevRO);
    restore('IntersectionObserver', prevIO);
  }
};

run();
