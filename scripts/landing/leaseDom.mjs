import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const threeEntry = require.resolve('three');

export const trackObjectDisposal = (root, state) => {
  const tracker = state ?? {
    geoms: new Set(),
    mats: new Set(),
    texs: new Set(),
    counts: { geoms: 0, mats: 0, texs: 0 },
  };
  const watch = (item, key) => {
    if (!item || tracker[key].has(item)) return;
    tracker[key].add(item);
    item.addEventListener('dispose', () => void (tracker.counts[key] += 1));
  };
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    watch(obj.geometry, 'geoms');
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
      watch(mat, 'mats');
      watch(mat?.map, 'texs');
    }
  });
  return tracker;
};

export const makeFakeElement = (tag, metrics) => {
  const children = [];
  const attrs = new Map();
  const listeners = new Map();
  const captures = new Set();
  const ctx2d = {
    clearRect: () => {
      metrics.clearRects += 1;
    },
    drawImage: () => {
      metrics.drawImages += 1;
    },
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    fillRect: () => {},
  };
  const el = {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    clientWidth: 640,
    clientHeight: 480,
    width: 0,
    height: 0,
    hidden: false,
    isConnected: true,
    parentNode: null,
    get ownerDocument() {
      return globalThis.document;
    },
    getRootNode: () => globalThis.document,
    closest: () => null,
    get children() {
      return children;
    },
    append(child) {
      if (child.parentNode && child.parentNode !== el) child.remove();
      if (!children.includes(child)) children.push(child);
      child.parentNode = el;
    },
    prepend(child) {
      if (child.parentNode && child.parentNode !== el) child.remove();
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      children.unshift(child);
      child.parentNode = el;
    },
    remove() {
      if (!el.parentNode) return;
      const list = el.parentNode.children;
      const idx = list.indexOf(el);
      if (idx >= 0) list.splice(idx, 1);
      el.parentNode = null;
    },
    querySelector: (sel) =>
      sel === 'canvas' ? children.find((c) => c.tagName === 'CANVAS') || null : null,
    querySelectorAll: (sel) =>
      sel === 'canvas' ? children.filter((c) => c.tagName === 'CANVAS') : [],
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (t, fn) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    removeEventListener: (t, fn) => {
      const arr = listeners.get(t);
      if (arr)
        listeners.set(
          t,
          arr.filter((item) => item !== fn),
        );
    },
    dispatchEvent: () => true,
    getContext: (kind) => (kind === '2d' ? ((metrics.getContext2d += 1), ctx2d) : null),
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      width: el.clientWidth,
      height: el.clientHeight,
    }),
    setPointerCapture: (id) => captures.add(id),
    hasPointerCapture: (id) => captures.has(id),
    releasePointerCapture: (id) => captures.delete(id),
  };
  return el;
};

export const recordListeners = (target) => {
  const listeners = new Map();
  target.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  target.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn);
  return {
    count: (type) => listeners.get(type)?.size ?? 0,
    emit: (type, event) => {
      for (const fn of [...(listeners.get(type) || [])]) {
        if (listeners.get(type).has(fn)) fn(event);
      }
    },
  };
};

export const targetIn = (tag) => ({
  tagName: tag.toUpperCase(),
  nodeType: 1,
  closest: (selector) => (selector.split(', ').includes(tag) ? {} : null),
});

export const dispatchKeyboard = (
  docEvents,
  winEvents,
  key,
  code,
  target,
  extra = {},
  whileHeld = () => {},
) => {
  let prevented = 0;
  const event = {
    key,
    code,
    target,
    ...extra,
    get defaultPrevented() {
      return prevented > 0;
    },
    preventDefault() {
      prevented += 1;
    },
  };
  docEvents.emit('keydown', event);
  winEvents.emit('keydown', event);
  whileHeld();
  winEvents.emit('keyup', event);
  return prevented;
};

export const prepareSceneFixture = async (tempDir) => {
  document.activeElement = document.body;
  window.location = new URL('https://example.test/assets/?asset=a');
  window.history = { pushState() {}, replaceState() {} };
  globalThis.matchMedia = () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  });
  const { THREE, readWorldManifest, WORLD_WIRE_FIXTURE } = await buildLeaseBundle(tempDir);
  let cameraPosition;
  THREE.WebGLRenderer.prototype.render = (_scene, camera) => {
    if (camera.isPerspectiveCamera) cameraPosition = camera.position.clone();
  };
  globalThis.fetch = async (url) => {
    if (url.endsWith('.world.json')) {
      return makeWorldManifestResponse(readWorldManifest, WORLD_WIRE_FIXTURE, 'test', 1, [
        { cx: 0, cz: 0 },
      ]);
    }
    if (url.endsWith('.height.bin')) return makeHeightBinResponse(WORLD_WIRE_FIXTURE);
    return new Response(makeMinimalGlb(true));
  };
  return () => cameraPosition.clone();
};

export const installDomGlobals = (metrics) => {
  const prev = {
    window: globalThis.window,
    self: globalThis.self,
    document: globalThis.document,
    matchMedia: globalThis.matchMedia,
    ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ProgressEvent: globalThis.ProgressEvent,
    fetch: globalThis.fetch,
  };
  const intersectionByEl = new Map();
  const doc = {
    hidden: false,
    fullscreenElement: null,
    body: { dataset: { siteCopy: '{}' } },
    createElement: (tag) => makeFakeElement(tag, metrics),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    document: doc,
    devicePixelRatio: 2,
    location: { href: 'https://example.test/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  globalThis.window = win;
  globalThis.self ??= globalThis;
  globalThis.document = doc;
  globalThis.matchMedia = win.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class {
    constructor(cb) {
      this.cb = cb;
    }
    observe(target) {
      intersectionByEl.set(target, this.cb);
    }
    disconnect() {}
  };
  const rafTimers = new Set();
  globalThis.requestAnimationFrame = (cb) => {
    const id = setTimeout(() => {
      rafTimers.delete(id);
      cb(performance.now());
    }, 1);
    rafTimers.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafTimers.delete(id);
    clearTimeout(id);
  };
  globalThis.ProgressEvent ??= class extends Event {
    constructor(type, init) {
      super(type);
      Object.assign(this, init);
    }
  };
  const setIntersecting = (el, isIntersecting) => {
    intersectionByEl.get(el)?.([{ target: el, isIntersecting }]);
  };
  const restore = () => {
    for (const id of rafTimers) clearTimeout(id);
    rafTimers.clear();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  return { doc, setIntersecting, restore };
};

export const buildLeaseBundle = async (tempDir, { instrumentLoad = false } = {}) => {
  const outfile = path.join(tempDir, 'lease-harness.bundle.mjs');
  const sdkIndexPath = path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts');
  const viewportEnvPath = path.join(repoRoot, 'packages/render-core/src/viewportEnvironment.ts');
  const loadInstrumentPlugin = {
    name: 'viewer-load-instrument-proxy',
    setup(b) {
      b.onResolve({ filter: /adapters\/v185\/index\.ts$/ }, (args) =>
        args.importer === '<virtual-sdk>'
          ? { path: sdkIndexPath }
          : { path: '<virtual-sdk>', namespace: 'viewer-test-proxy' },
      );
      b.onResolve({ filter: /viewportEnvironment\.ts$/ }, (args) =>
        args.importer === '<virtual-env>'
          ? { path: viewportEnvPath }
          : { path: '<virtual-env>', namespace: 'viewer-test-proxy' },
      );
      b.onLoad({ filter: /^<virtual-sdk>$/, namespace: 'viewer-test-proxy' }, () => ({
        contents: `
          export * from ${JSON.stringify(sdkIndexPath)};
          import { createAshfoxRuntime as realCreateAshfoxRuntime } from ${JSON.stringify(sdkIndexPath)};
          export const createAshfoxRuntime = (opts) => {
            const rt = realCreateAshfoxRuntime(opts);
            const hooks = globalThis.__ashfoxViewerTestHooks;
            if (!hooks) return rt;
            const record = { scene: opts.scene, runtimeDisposes: 0, worlds: [] };
            hooks.runtimes.push(record);
            const origRtDispose = rt.dispose.bind(rt);
            rt.dispose = () => {
              record.runtimeDisposes += 1;
              origRtDispose();
            };
            const origLoadWorld = rt.loadWorld.bind(rt);
            rt.loadWorld = async (src, worldOpts) => {
              const world = await origLoadWorld(src, worldOpts);
              const wRec = { src, scene: opts.scene, root: world.root, worldDisposes: 0, runtime: record };
              record.worlds.push(wRec);
              const origWorldDispose = world.dispose.bind(world);
              world.dispose = () => {
                wRec.worldDisposes += 1;
                origWorldDispose();
              };
              const origStreamAround = world.streamAround.bind(world);
              world.streamAround = (...args) =>
                hooks.onStreamAround
                  ? hooks.onStreamAround(wRec, worldOpts?.signal, () => origStreamAround(...args))
                  : origStreamAround(...args);
              const origAttachAtmo = world.attachAtmosphere.bind(world);
              world.attachAtmosphere = (...args) =>
                hooks.onAttachAtmosphere
                  ? hooks.onAttachAtmosphere(wRec, () => origAttachAtmo(...args))
                  : origAttachAtmo(...args);
              return world;
            };
            return rt;
          };
        `,
        resolveDir: repoRoot,
        loader: 'js',
      }));
      b.onLoad({ filter: /^<virtual-env>$/, namespace: 'viewer-test-proxy' }, () => ({
        contents: `
          export * from ${JSON.stringify(viewportEnvPath)};
          import { createStudioEnvironment as realCreateStudioEnvironment } from ${JSON.stringify(viewportEnvPath)};
          export const createStudioEnvironment = (...args) => {
            const studio = realCreateStudioEnvironment(...args);
            const hooks = globalThis.__ashfoxViewerTestHooks;
            if (!hooks) return studio;
            const sRec = { disposes: 0 };
            hooks.studios.push(sRec);
            const origDispose = studio.dispose.bind(studio);
            studio.dispose = () => {
              sRec.disposes += 1;
              origDispose();
            };
            const origPrepare = studio.prepare.bind(studio);
            studio.prepare = (root) => {
              if (hooks.onPrepareStudio) hooks.onPrepareStudio(root, sRec);
              return origPrepare(root);
            };
            return studio;
          };
        `,
        resolveDir: repoRoot,
        loader: 'js',
      }));
    },
  };
  const threeProxyPlugin = {
    name: 'three-test-proxy',
    setup(b) {
      b.onResolve({ filter: /^three$/ }, (args) =>
        args.importer === '<virtual-three>'
          ? { path: threeEntry }
          : { path: '<virtual-three>', namespace: 'three-proxy' },
      );
      b.onLoad({ filter: /.*/, namespace: 'three-proxy' }, () => ({
        contents: `
          export * from 'three';
          import * as RealThree from 'three';
          export const metrics = (globalThis.__ashfoxLeaseTestMetrics ??= {
            pmremCount: 0,
            pmremFromSceneCount: 0,
            pmremFromCubemapCount: 0,
            pmremDisposeCount: 0,
          });
          export class WebGLRenderer {
            constructor() {
              this.domElement = document.createElement('canvas');
              this.coordinateSystem = RealThree.WebGLCoordinateSystem;
              this.xr = { enabled: false };
              this.shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false, type: RealThree.PCFShadowMap };
              this.toneMapping = RealThree.NoToneMapping;
              this.toneMappingExposure = 1;
              this.outputColorSpace = RealThree.SRGBColorSpace;
              this.localClippingEnabled = false;
              this.capabilities = { isWebGL2: true, maxSamples: 4 };
              this._dpr = 1;
              this._size = { w: 300, h: 150 };
            }
            getContext() {
              return {
                RENDERER: 0x1f01,
                RENDERBUFFER: 0x8d41,
                RGBA16F: 0x881a,
                DEPTH_COMPONENT24: 0x81a6,
                SAMPLES: 0x80a9,
                getParameter: () => 'Apple GPU',
                getExtension: () => null,
                getInternalformatParameter: () => Int32Array.of(4, 2),
              };
            }
            getPixelRatio() { return this._dpr; }
            setPixelRatio(v) { this._dpr = v; }
            setSize(w, h) { this._size = { w, h }; this.domElement.width = Math.round(w * this._dpr); this.domElement.height = Math.round(h * this._dpr); }
            getSize(v) { return v.set(this._size.w, this._size.h); }
            getClearColor(t) { return t.set(0); }
            getClearAlpha() { return 1; }
            setClearColor() {}
            setClearAlpha() {}
            getRenderTarget() { return null; }
            setRenderTarget() {}
            getDrawingBufferSize(v) { return v.set(Math.round(this._size.w * this._dpr), Math.round(this._size.h * this._dpr)); }
            getActiveCubeFace() { return 0; }
            getActiveMipmapLevel() { return 0; }
            setViewport() {}
            setScissorTest() {}
            clear() {}
            clearDepth() {}
            initTexture() {}
            render() {}
            dispose() {}
          }
          export class PMREMGenerator {
            constructor() { metrics.pmremCount += 1; }
            fromScene() { metrics.pmremFromSceneCount += 1; return { texture: new RealThree.Texture(), dispose: () => {} }; }
            fromCubemap() { metrics.pmremFromCubemapCount += 1; return { texture: new RealThree.Texture(), dispose: () => {} }; }
            dispose() { metrics.pmremDisposeCount += 1; }
          }
        `,
        resolveDir: repoRoot,
        loader: 'js',
      }));
    },
  };
  await build({
    stdin: {
      contents: `
        import * as THREE from 'three';
        export { THREE };
        export {
          createViewportHost,
          getActiveWebGlContextCount,
        } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/viewer/viewportHost.ts'))};
        export {
          createGroundContactShadow,
          createStudioEnvironment,
          groundContactY,
        } from ${JSON.stringify(path.join(repoRoot, 'packages/render-core/src/viewportEnvironment.ts'))};
        export { computeRenderedSceneBounds } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/three/adapters/v185/index.ts'))};
        export { createStudioStage } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/scene.js'))};
        export const defaultLook=ASHFOX_DEFAULT_LOOK;
        export { readWorldManifest } from ${JSON.stringify(path.join(repoRoot, 'packages/library/sdk/spec/worldManifest.ts'))};
        export { WORLD_WIRE_FIXTURE } from ${JSON.stringify(path.join(repoRoot, 'packages/engine-core/tests/project/worldwirefix.ts'))};
        import ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer.js'))};
      `,
      resolveDir: repoRoot,
      loader: 'js',
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    loader: SDK_TEXT_LOADERS,
    define: require('./build/inspect.js').landingLookDefines(),
    plugins: instrumentLoad ? [threeProxyPlugin, loadInstrumentPlugin] : [threeProxyPlugin],
  });
  return import(pathToFileURL(outfile).href);
};

export const makeMinimalGlb = (withMesh = false) => {
  const bin = withMesh ? Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer) : null;
  const doc = withMesh
    ? {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bin.length }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: 3,
            type: 'VEC3',
            min: [0, 0, 0],
            max: [1, 1, 0],
          },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        nodes: [{ mesh: 0 }],
        scenes: [{ nodes: [0] }],
        scene: 0,
      }
    : { asset: { version: '2.0' }, scenes: [{ nodes: [] }], scene: 0 };
  const json = Buffer.from(JSON.stringify(doc));
  const jPad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bChunkLen = bin ? 8 + bin.length : 0;
  const out = Buffer.alloc(12 + 8 + jPad.length + bChunkLen);
  Buffer.from('glTF', 'ascii').copy(out, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jPad.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jPad.copy(out, 20);
  if (bin) {
    const off = 20 + jPad.length;
    out.writeUInt32LE(bin.length, off);
    out.writeUInt32LE(0x004e4942, off + 4);
    bin.copy(out, off + 8);
  }
  return out;
};

export const makeWorldManifestResponse = (
  readWorldManifest,
  fixture,
  id,
  chunksPerAxis,
  chunks,
  extra = {},
) =>
  new Response(
    JSON.stringify(
      readWorldManifest({
        ...fixture,
        id,
        size: chunksPerAxis * 64,
        chunkSize: 64,
        chunksPerAxis,
        chunks,
        ...extra,
      }),
    ),
    { status: 200 },
  );

export const makeHeightBinResponse = (fixture) =>
  new Response(new Uint8Array(fixture.heightBin.samplesPerAxis ** 2 * 2), { status: 200 });

export const withMockFetch = async (fn, run) => {
  const prev = globalThis.fetch;
  globalThis.fetch = fn;
  try {
    return await run();
  } finally {
    globalThis.fetch = prev;
  }
};
