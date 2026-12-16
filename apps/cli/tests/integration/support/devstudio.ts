import * as THREE from 'three';
import type { createStudioEnvironment } from '../../../../../packages/render-core/src/viewportEnvironment';
import type {
  ViewerContext,
  ViewerDom,
} from '../../../../../packages/render-core/src/devViewer/contract';
import { createAssetViewer } from '../../../../../packages/render-core/src/viewer/assetViewer';

export const stubStudio: typeof createStudioEnvironment = (_renderer, scene) => {
  const key = new THREE.DirectionalLight();
  scene.add(key);
  return {
    prepare() {},
    setCamera() {},
    render() {},
    rebake() {},
    setBackdrop() {},
    dispose() {
      key.dispose();
    },
  };
};

export interface StubElement {
  textContent: string;
  value: string;
  type?: string;
  min?: string;
  max?: string;
  tabIndex?: number;
  style: Record<string, string>;
  clientWidth: number;
  clientHeight: number;
  isConnected: boolean;
  parentNode: StubElement | null;
  children: StubElement[];
  replaceChildren: (...items: StubElement[]) => void;
  appendChild: (item: StubElement) => StubElement;
  append: (...items: StubElement[]) => void;
  prepend: (...items: StubElement[]) => void;
  remove: () => void;
  querySelectorAll: () => StubElement[];
  setAttribute: () => void;
  removeAttribute: () => void;
  addEventListener: () => void;
  removeEventListener: () => void;
  getRootNode: () => StubElement;
  ownerDocument: {
    addEventListener: () => void;
    removeEventListener: () => void;
  };
  getBoundingClientRect: () => {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export const makeStubEl = (): StubElement => {
  const el: StubElement = {
    textContent: '',
    value: '',
    style: { display: '' },
    clientWidth: 400,
    clientHeight: 400,
    isConnected: true,
    parentNode: null,
    children: [],
    replaceChildren: (...items) => void (el.children = [...items]),
    appendChild: (item) => {
      item.parentNode = el;
      el.children.push(item);
      return item;
    },
    append: (...items) => {
      for (const item of items) {
        item.parentNode = el;
        el.children.push(item);
      }
    },
    prepend: (...items) => {
      for (const item of items) {
        item.parentNode = el;
        el.children.unshift(item);
      }
    },
    remove: () => {
      if (!el.parentNode) return;
      el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
      el.parentNode = null;
    },
    querySelectorAll: () => [],
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    getRootNode: () => el,
    ownerDocument: {
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  };
  return el;
};

const makeStubRenderer = (): THREE.WebGLRenderer => {
  let dpr = 1;
  const domElement = makeStubEl();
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

export const createStubViewerContext = (): ViewerContext => {
  const dom = {
    viewport: makeStubEl(),
    preview2d: makeStubEl(),
    titleEl: makeStubEl(),
    auditEl: makeStubEl(),
    inspectEl: makeStubEl(),
    copyBtn: makeStubEl(),
    diagEl: makeStubEl(),
    entrySelect: makeStubEl(),
    playback: makeStubEl(),
  } as unknown as ViewerDom;
  const viewer = createAssetViewer(dom.viewport, {
    createRenderer: makeStubRenderer,
    createStudioEnvironment: stubStudio,
    enableDblClickReset: false,
  });
  viewer.camera.position.set(0, 0, 10);
  viewer.camera.lookAt(0, 0, 0);
  viewer.camera.updateMatrixWorld();
  viewer.camera.updateProjectionMatrix();
  return { dom, viewer, activeRefs: [], selectable: [], highlight: null };
};

import assert from 'node:assert/strict';
import { createHotReloadHandle } from '../../../../../packages/library/sdk/three/core/hotReload';
import type { AshfoxAssetUpdateEvent } from '../../../../../packages/library/sdk/three/core/types';
import { subscribeDevViewerState } from '../../../../../packages/render-core/src/devViewer/events';
import type { DevViewerState } from '@ashfox/render-core';

type TestListener = ((this: EventSource, event: MessageEvent) => void) | EventListenerObject | null;

async function* readDevEventData(url: string): AsyncGenerator<string, void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  assert.ok(res.body);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const frames = (buffer + value).split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        assert.match(frame, /^data: /);
        yield frame.slice(6);
      }
    }
  } finally {
    await reader.cancel();
  }
}

class TestEventSource extends EventTarget implements EventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly readyState = 1;
  readonly withCredentials = false;
  onerror = null;
  onmessage = null;
  onopen = null;
  readonly url: string;
  private readonly listeners = new Set<(this: EventSource, event: MessageEvent) => void>();
  constructor(url: string | URL) {
    super();
    this.url = String(url);
  }
  addEventListener(type: string, listener: TestListener): void {
    if (type === 'message' && typeof listener === 'function') this.listeners.add(listener);
  }
  removeEventListener(type: string, listener: TestListener): void {
    if (type === 'message' && typeof listener === 'function') this.listeners.delete(listener);
  }
  dispatchMessage(data: string): void {
    const event = new MessageEvent('message', { data });
    for (const listener of this.listeners) listener.call(this, event);
  }
  close(): void {}
}

export const observeDevEvents = (devServerUrl: string) => {
  let events: TestEventSource | undefined;
  const assetUpdates: AshfoxAssetUpdateEvent[] = [];
  const sdk = createHotReloadHandle(
    {
      isDisposed: () => false,
      manifestUrl: undefined,
      fetchFn: fetch,
      onInvalidate: () => {},
      handles: new Set(),
    },
    {
      devServerUrl,
      EventSourceCtor: class extends TestEventSource {
        constructor(url: string | URL) {
          super(url);
          events = this;
        }
      },
      onAssetUpdated: (event) => void assetUpdates.push(event),
    },
  );
  const source = events;
  assert.ok(source);
  const stateRequests: Promise<DevViewerState>[] = [];
  const fetchState = async (): Promise<DevViewerState> => {
    const res = await fetch(`${devServerUrl}/api/state`);
    assert.equal(res.status, 200);
    return res.json() as Promise<DevViewerState>;
  };
  subscribeDevViewerState(source, async () => {
    stateRequests.push(fetchState());
  });
  const dispatch = (data: string): void => source.dispatchMessage(data);
  const deliver = async (stream: AsyncGenerator<string, void>, expected: object): Promise<void> => {
    const frame = await stream.next();
    assert.ok(!frame.done);
    assert.deepEqual(JSON.parse(frame.value), expected);
    dispatch(frame.value);
  };
  return {
    sdk,
    assetUpdates,
    fetchState,
    stateRequests,
    dispatch,
    deliver,
    connect: () => readDevEventData(source.url),
  };
};
