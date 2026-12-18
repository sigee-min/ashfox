import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import { POM_BOUNDS_ATTRIBUTE } from '../../../library/sdk/spec/surface';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../library/sdk/spec/look';
import { WORLD_ATMOSPHERE_WIRE } from '../../../library/sdk/spec/lookWire';
import { WORLD_WATER_WIRE } from '../../../library/sdk/spec/waterWire';
import { wireRegistryError, wireRequired, type WireRegistry } from '../../../library/sdk/spec/wire';
import {
  PORTABLE_WIRE_SCHEMAS,
  assertValidPortableWireSchemas,
} from '../../../library/sdk/spec/wireRegistry';
import {
  createAshfoxRuntime,
  getWorldLighting,
  type AshfoxWorldHandle,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { worldChunkFile } from '../../src/exports/worldSdk';
import { makeWorldWire, withFakeRaf } from './harness';

// #300 A4: the canonical Three.js SDK world loader validates the wire schema
// before fetching any horizon, chunk or height bin, and rejects corrupt `.height.bin` sidecars.
const VALID = makeWorldWire({
  id: 'wire_world',
  chunks: [
    { cx: 0, cz: 0, boundsMin: [-64, 0, -64], boundsMax: [0, 16, 0], heightMin: 0, heightMax: 16 },
  ],
});

type Doc = Record<string, unknown>;
const INVALID: readonly (readonly [string, Doc, RegExp])[] = [
  ['wrong version', { ...VALID, schemaVersion: 2 }, /schemaVersion/],
  ['implicit grid', { ...VALID, chunksPerAxis: undefined }, /chunksPerAxis/],
  ['missing heightBin', { ...VALID, heightBin: undefined }, /heightBin/],
  ['duplicate chunk', { ...VALID, chunks: [...VALID.chunks, ...VALID.chunks] }, /duplicates/],
];

/** `JSON.stringify` drops `undefined`, turning the overrides above into missing fields. */
const wire = (doc: Doc): Doc => JSON.parse(JSON.stringify(doc)) as Doc;

const testThreeSdkRejects = async (): Promise<void> => {
  let loads = 0;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    loader: {
      loadAsync: async (url: string) => {
        loads += 1;
        throw new Error(`unexpected template load ${url}`);
      },
    },
  });
  try {
    for (const [label, doc, pattern] of INVALID) {
      await assert.rejects(
        runtime.loadWorld('wire_world', { manifest: wire(doc) as never, streamSidecars: false }),
        pattern,
        label,
      );
    }
    assert.equal(loads, 0, 'no horizon or chunk template is acquired for a rejected manifest');
  } finally {
    runtime.dispose();
  }
};

const testFetchManifestRejects = async (): Promise<void> => {
  let glbLoads = 0;
  for (const [label, doc, pattern] of INVALID) {
    let binFetches = 0;
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      fetchFn: async (url) => {
        if (String(url).endsWith('.height.bin')) binFetches += 1;
        return new Response(JSON.stringify(wire(doc)));
      },
      loader: {
        loadAsync: async () => {
          glbLoads += 1;
          return { scene: new THREE.Group(), animations: [] } as never;
        },
      },
    });
    try {
      await assert.rejects(runtime.loadWorld('https://example.test/w.world.json'), pattern, label);
    } finally {
      runtime.dispose();
    }
    assert.equal(binFetches, 0, `${label}: no height bin is fetched`);
  }
  assert.equal(glbLoads, 0, 'no GLB is loaded for a rejected manifest');
};

const testSdkDecodesHeightBins = async (): Promise<void> => {
  const bin = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x01, 0x01, 0x00]);
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (url) =>
      String(url).endsWith('.height.bin') ? new Response(bin) : new Response(JSON.stringify(VALID)),
    loader: {
      loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never,
    },
  });
  try {
    const world = await runtime.loadWorld('https://example.test/w.world.json', {
      streamSidecars: true,
      enableAtmosphere: false,
    });
    const chunk = await world.loadChunk(0, 0);
    const field = chunk?.heightField;
    assert.ok(field?.heights instanceof Float32Array, 'height bins decode to metres');
    assert.deepEqual(
      Array.from(field.heights),
      [0, 16, (256 / 65535) * 16, (1 / 65535) * 16].map(Math.fround),
    );
    assert.equal(field.spacing, 32);
  } finally {
    runtime.dispose();
  }
};

const testThreeSdkRejectsTruncatedHeightBin = async (): Promise<void> => {
  const validBin = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x01, 0x01, 0x00]);
  const manifest = {
    ...VALID,
    chunks: [
      ...VALID.chunks,
      { cx: 1, cz: 0, boundsMin: [0, 0, -64], boundsMax: [64, 16, 0], heightMin: 0, heightMax: 16 },
    ],
  };
  let corruptChunk0 = true;
  await withFakeRaf(async () => {
    const scene = new THREE.Scene();
    const runtime = createAshfoxRuntime({
      scene,
      loader: {
        loadAsync: async () => {
          const group = new THREE.Group();
          const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
          mesh.position.set(-32, 0, -32);
          group.add(mesh);
          return { scene: group, animations: [] } as never;
        },
      },
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('c_0_0.height.bin')) {
          return new Response(corruptChunk0 ? new Uint8Array(6) : validBin);
        }
        if (url.endsWith('c_1_0.height.bin')) return new Response(validBin);
        return new Response(null, { status: 404 });
      },
    });
    try {
      const world = await runtime.loadWorld('wire_world', {
        manifest: manifest as never,
        streamSidecars: true,
        enableAtmosphere: false,
      });
      const baseChildren = world.root.children.length;
      await assert.rejects(world.loadChunk(0, 0), /height bin holds 6 bytes, expected 8/);
      assert.equal(world.root.children.length, baseChildren);
      assert.equal(world.root.getObjectByName('c_0_0'), undefined);
      assert.equal(world.getLoadedChunks().length, 0);

      const chunk1 = await world.loadChunk(1, 0);
      assert.ok(chunk1?.heightField);
      assert.deepEqual(
        Array.from(chunk1.heightField.heights),
        [0, 16, (256 / 65535) * 16, (1 / 65535) * 16].map(Math.fround),
      );
      assert.ok(world.root.getObjectByName('c_1_0'));

      corruptChunk0 = false;
      const retried = await world.loadChunk(0, 0);
      assert.ok(retried?.heightField && world.root.getObjectByName('c_0_0'));
    } finally {
      runtime.dispose();
    }
  }, true);
};

const makeWorldDoc = (
  id: string,
  chunksPerAxis: number,
  coords: readonly (readonly [number, number])[],
) => {
  const chunkSize = 64;
  const size = chunkSize * chunksPerAxis;
  const origin = -size * 0.5;
  return {
    ...VALID,
    id,
    size,
    chunkSize,
    chunksPerAxis,
    chunks: coords.map(([cx, cz]) => ({
      cx,
      cz,
      boundsMin: [origin + cx * chunkSize, 0, origin + cz * chunkSize],
      boundsMax: [origin + (cx + 1) * chunkSize, 16, origin + (cz + 1) * chunkSize],
      heightMin: 0,
      heightMax: 16,
    })),
  };
};

interface WorldUrlCase {
  readonly id: string;
  readonly manifestUrl: string;
  readonly baseUrl: string;
  readonly query: string;
  readonly chunksPerAxis: number;
  readonly coords: readonly (readonly [number, number])[];
  readonly missingHeightKey: string | null;
}

const assertWorldChunkUrls = async (
  worldCase: WorldUrlCase,
  validBin: Uint8Array<ArrayBuffer>,
): Promise<void> => {
  const doc = makeWorldDoc(worldCase.id, worldCase.chunksPerAxis, worldCase.coords);
  const seenFetches: string[] = [];
  const seenGlbs: string[] = [];
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (input) => {
      const url = String(input);
      seenFetches.push(url);
      if (url.includes(`${worldCase.id}.world.json`)) return new Response(JSON.stringify(doc));
      if (worldCase.missingHeightKey && url.includes(worldCase.missingHeightKey)) {
        return new Response(null, { status: 404 });
      }
      if (url.includes('.height.bin')) return new Response(validBin);
      return new Response(null, { status: 404 });
    },
    loader: {
      loadAsync: async (url: string) => {
        seenGlbs.push(url);
        return { scene: new THREE.Group(), animations: [] } as never;
      },
    },
  });
  try {
    const world = await runtime.loadWorld(worldCase.manifestUrl, {
      streamSidecars: true,
      enableAtmosphere: false,
    });
    const chunks = await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
    const expectedGlbs = worldCase.coords.map(
      ([cx, cz]) => `${worldCase.baseUrl}${worldChunkFile(cx, cz, 'glb')}${worldCase.query}`,
    );
    const expectedHeights = worldCase.coords.map(
      ([cx, cz]) => `${worldCase.baseUrl}${worldChunkFile(cx, cz, 'height')}${worldCase.query}`,
    );
    assert.deepEqual(
      seenGlbs.filter((u) => u.includes('/chunks/')).sort(),
      expectedGlbs.slice().sort(),
      `${worldCase.id}: chunk GLB fetch URLs derive from worldChunkFile`,
    );
    assert.deepEqual(
      seenFetches.filter((u) => u.includes('.height.bin')).sort(),
      expectedHeights.slice().sort(),
      `${worldCase.id}: chunk height-bin fetch URLs derive from worldChunkFile`,
    );
    const expectedBinCount = worldCase.missingHeightKey
      ? worldCase.coords.length - 1
      : worldCase.coords.length;
    assert.equal(chunks.filter((c) => c?.heightField).length, expectedBinCount);
  } finally {
    runtime.dispose();
  }
};

const testRenderCoreChunkUrlsUseWorldChunkFile = async (): Promise<void> => {
  const validBin = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x01, 0x01, 0x00]);
  const cases: readonly WorldUrlCase[] = [
    {
      id: 'meadow_world',
      manifestUrl: 'https://cdn.example/worlds/meadow/meadow_world.world.json?v=abc123',
      baseUrl: 'https://cdn.example/worlds/meadow/',
      query: '?v=abc123',
      chunksPerAxis: 2,
      coords: [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ],
      missingHeightKey: null,
    },
    {
      id: 'harbor_world',
      manifestUrl: 'https://cdn.example/nested/harbor/harbor_world.world.json',
      baseUrl: 'https://cdn.example/nested/harbor/',
      query: '',
      chunksPerAxis: 3,
      coords: [
        [0, 0],
        [2, 1],
      ],
      missingHeightKey: worldChunkFile(2, 1, 'height'),
    },
  ];
  for (const worldCase of cases) await assertWorldChunkUrls(worldCase, validBin);
};

function boundedAtlas() {
  const geometry = new THREE.PlaneGeometry().translate(-32, 0, -32);
  geometry.setAttribute(
    POM_BOUNDS_ATTRIBUTE.toLowerCase(),
    new THREE.Uint16BufferAttribute(new Uint16Array(16), 4, true),
  );
  const material = new THREE.MeshStandardMaterial({
    roughnessMap: new THREE.DataTexture(new Uint8Array(4), 1, 1),
  });
  material.userData.pomDepthM = 0.03;
  return new THREE.Mesh(geometry, material);
}

function assertAtlasTier(root: THREE.Object3D, tier: LookQualityTier) {
  const mesh = root.children[0];
  assert.ok(mesh instanceof THREE.Mesh);
  const material: THREE.Material = mesh.material;
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  const steps = LOOK_QUALITY_TIERS[tier].pomSteps;
  assert.equal(material.customProgramCacheKey().includes('|pom:'), steps > 0);
  if (steps) assert.ok(shader.fragmentShader.includes('#define ASHFOX_POM_STEPS ' + steps + '\n'));
  else assert.ok(!shader.fragmentShader.includes('ASHFOX_ATLAS_POM'));
  return { material, vertex: shader.vertexShader, fragment: shader.fragmentShader };
}

// #2077 Existing and new chunks agree even if relief starts disabled.
async function testAtlasStream(
  runtimeTier?: LookQualityTier,
  override?: LookQualityTier,
  enableAtmosphere = false,
) {
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    quality: runtimeTier,
    loader: {
      loadAsync: async () =>
        ({
          scene: new THREE.Group().add(boundedAtlas()),
          animations: [],
        }) as never,
    },
  });
  try {
    const manifest = makeWorldDoc('atlas', 2, [
      [0, 0],
      [1, 0],
    ]);
    const world = await runtime.loadWorld('atlas', {
      manifest: manifest as never,
      quality: override,
      enableAtmosphere,
      streamSidecars: false,
    });
    const first = await world.loadChunk(0, 0);
    assert.ok(first);
    const initial = override ?? runtimeTier ?? 'balanced';
    const { material } = assertAtlasTier(first.root, initial);
    const next = initial === 'mobile' ? 'high' : 'mobile';
    world.setQuality(next);
    const second = await world.loadChunk(1, 0);
    assert.ok(second);
    const { material: other, ...fresh } = assertAtlasTier(second.root, next);
    const { material: rendered, ...existing } = assertAtlasTier(first.root, next);
    assert.equal(rendered.customProgramCacheKey(), other.customProgramCacheKey());
    assert.deepEqual(existing, fresh);
    if (enableAtmosphere) {
      assert.match(rendered.customProgramCacheKey(), /\|aerial$/);
      assert.notEqual(rendered, other);
    }
    assert.ok(world.unloadChunk(1, 0));
    const version = other.version;
    world.setQuality(initial);
    assertAtlasTier(first.root, initial);
    assert.equal(other.version, version);
    if (enableAtmosphere) return;
    material.dispose();
    const disposed = material.version;
    world.setQuality(next);
    assert.equal(material.version, disposed);
  } finally {
    runtime.dispose();
  }
}

// #2080 Reject non-string and unknown tiers before manifest fetch or template acquisition.
async function testInitialQuality() {
  let calls = 0;
  const fail = async () => {
    calls++;
    throw new Error('unexpected load');
  };
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    quality: 'invalid' as never,
    loader: { loadAsync: fail },
    fetchFn: fail,
  });
  try {
    await assert.rejects(runtime.loadWorld('world'), /Invalid quality/);
    for (const quality of ['unknown', null, 1, false, ['high'], {}, 'toString']) {
      await assert.rejects(
        runtime.loadWorld('world', { quality: quality as never }),
        /Invalid quality/,
      );
      await assert.rejects(
        runtime.loadWorld('world', { quality: quality as never, manifest: VALID as never }),
        /Invalid quality/,
      );
    }
    assert.equal(calls, 0);
  } finally {
    runtime.dispose();
  }
  await testAtlasStream();
  await testAtlasStream('mobile');
  await testAtlasStream('mobile', 'high');
  await testAtlasStream('high', undefined, true);
}

const testWorldStreamBackoff = async (): Promise<void> => {
  const manifest = makeWorldWire({
    id: 'backoff_world',
    chunks: [
      { cx: 0, cz: 0 },
      { cx: 1, cz: 0 },
      { cx: 0, cz: 1 },
      { cx: 1, cz: 1 },
    ],
  });
  let clock = 5000;
  const attempts = new Map<string, number>();
  let shouldFailChunk00 = true;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (url) =>
      String(url).endsWith('.world.json')
        ? new Response(JSON.stringify(manifest))
        : new Response(null, { status: 404 }),
    loader: {
      loadAsync: async (url: string) => {
        const key = url.match(/c_(\d+_\d+)\.glb/)?.[1] ?? 'unknown';
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
        if (key === '0_0' && shouldFailChunk00) throw new Error('transient network error');
        if (key === '1_0') throw new Error('persistent 404');
        const group = new THREE.Group();
        group.name = `chunk_${key}`;
        return { scene: group, animations: [] } as never;
      },
    },
  });
  try {
    const world = await runtime.loadWorld('https://example.test/backoff.world.json', {
      now: () => clock,
      streamSidecars: false,
      enableAtmosphere: false,
    });
    const near00 = new THREE.Vector3(-32, 0, -32);
    await world.streamAround(near00, 30);
    assert.equal(attempts.get('0_0'), 1);
    for (const dt of [16, 100, 500, 999]) {
      clock = 5000 + dt;
      await world.streamAround(near00, 30);
    }
    assert.equal(attempts.get('0_0'), 1);
    clock = 6000;
    await world.streamAround(near00, 30);
    assert.equal(attempts.get('0_0'), 2);
    clock = 7500;
    await world.streamAround(near00, 30);
    assert.equal(attempts.get('0_0'), 2);
    shouldFailChunk00 = false;
    clock = 8000;
    await world.streamAround(near00, 30);
    assert.equal(attempts.get('0_0'), 3);
    assert.equal(
      world.getLoadedChunks().some((c) => c.cx === 0 && c.cz === 0),
      true,
    );

    const near10 = new THREE.Vector3(32, 0, -32);
    await world.streamAround(near10, 30);
    assert.equal(attempts.get('1_0'), 1);
    await world.streamAround(new THREE.Vector3(500, 0, 500), 30);
    await world.streamAround(near10, 30);
    assert.equal(attempts.get('1_0'), 2);
    world.dispose();
    clock = 100_000;
    await world.streamAround(near10, 30);
    assert.equal(attempts.get('1_0'), 2);
  } finally {
    runtime.dispose();
  }
};

const testScheduledCommits = async (): Promise<void> => {
  const commitManifest = {
    ...VALID,
    id: 'commit_world',
    chunks: [
      { cx: 0, cz: 0 },
      { cx: 1, cz: 0 },
      { cx: 0, cz: 1 },
      { cx: 1, cz: 1 },
    ],
  };
  const settlesThisTurn = <T>(result: Promise<T>) =>
    Promise.race([result, nextTurn().then(() => assert.fail('commit frame did not settle'))]);
  const withScheduledLoad = async (
    onChunkMount: (count: number) => number,
    verify: (s: {
      world: AshfoxWorldHandle;
      load: Promise<unknown>;
      abort: () => void;
      dispose: () => void;
      releases: () => number;
      mountCount: () => number;
      runFrame: () => Promise<void>;
    }) => Promise<void>,
  ) =>
    withFakeRaf(async (frames, clock) => {
      const controller = new AbortController();
      let releases = 0;
      let mounted = 0;
      const runtime = createAshfoxRuntime({
        scene: new THREE.Scene(),
        fetchFn: async (url) =>
          String(url).endsWith('.height.bin')
            ? new Response(null, { status: 404 })
            : Response.json(commitManifest),
        loader: {
          loadAsync: async (url: string) => {
            const scene = new THREE.Group();
            if (url.includes('/chunks/')) {
              const mesh = new THREE.Mesh();
              mesh.geometry.addEventListener('dispose', () => (releases += 1));
              scene.add(mesh);
            }
            return { scene, animations: [] } as never;
          },
        },
      });
      try {
        const world = await runtime.loadWorld('https://example.test/commit.world.json', {
          signal: controller.signal,
          streamSidecars: false,
          enableAtmosphere: false,
        });
        const origAdd = world.root.add.bind(world.root);
        world.root.add = (...objects: THREE.Object3D[]) => {
          for (const obj of objects) {
            if (obj.name.startsWith('c_')) {
              mounted += 1;
              clock.advance(onChunkMount(mounted));
            }
          }
          return origAdd(...objects);
        };
        const load = Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
        await verify({
          world,
          load,
          abort: () => controller.abort(),
          dispose: () => runtime.dispose(),
          releases: () => releases,
          mountCount: () => mounted,
          runFrame: async () => {
            await nextTurn();
            assert.equal(frames.size, 1);
            const [id, cb] = frames.entries().next().value!;
            frames.delete(id);
            cb(clock.now());
          },
        });
        assert.equal(frames.size, 0);
      } finally {
        runtime.dispose();
      }
    });

  // Failed commit stops cleanly & clears lighting on dispose.
  const failure = new Error('chunk mount failed');
  await withScheduledLoad(
    (count) => {
      if (count === 3) throw failure;
      return 0;
    },
    async ({ world, load, mountCount, dispose, runFrame }) => {
      const rejection = assert.rejects(load, (e) => e === failure);
      await runFrame();
      assert.equal(mountCount(), 2);
      assert.ok(getWorldLighting(world.root));
      await runFrame();
      await settlesThisTurn(rejection);
      assert.equal(mountCount(), 3);
      dispose();
      assert.equal(getWorldLighting(world.root), undefined);
    },
  );
  // Time/chunk commit budgets per frame.
  await withScheduledLoad(
    (count) => (count === 1 ? 2.5 : 0),
    async ({ load, mountCount, runFrame }) => {
      await runFrame();
      assert.equal(mountCount(), 1);
      await runFrame();
      assert.equal(mountCount(), 3);
      await runFrame();
      await settlesThisTurn(load);
      assert.equal(mountCount(), 4);
    },
  );
  // Abort + dispose releases pending chunks without mounting.
  await withScheduledLoad(
    () => 0,
    async ({ world, load, abort, dispose, mountCount, releases }) => {
      await nextTurn();
      abort();
      dispose();
      await settlesThisTurn(load);
      assert.equal(mountCount(), 0);
      assert.equal(releases(), 4);
      assert.equal(getWorldLighting(world.root), undefined);
    },
  );
  // Abort during manifest fetch.
  const controller = new AbortController();
  const abortRt = createAshfoxRuntime({
    scene: new THREE.Scene(),
    fetchFn: async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        ),
      );
    },
    loader: { loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never },
  });
  try {
    const p = abortRt.loadWorld('https://example.test/commit.world.json', {
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(p, { name: 'AbortError' });
  } finally {
    abortRt.dispose();
  }
  // Independent roots share decode concurrency slots per world & release late decodes once.
  const gridManifest = {
    ...VALID,
    size: 192,
    chunksPerAxis: 3,
    chunks: Array.from({ length: 9 }, (_, i) => ({ cx: 2 - (i % 3), cz: 2 - Math.floor(i / 3) })),
  };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const started: string[] = [];
  let freed = 0;
  const makeRt = () =>
    createAshfoxRuntime({
      scene: new THREE.Scene(),
      fetchFn: async (url) =>
        String(url).endsWith('.height.bin')
          ? new Response(null, { status: 404 })
          : Response.json(gridManifest),
      loader: {
        loadAsync: async (url: string) => {
          const scene = new THREE.Group();
          if (url.includes('/chunks/')) {
            started.push(url.split('/').pop()!);
            await gate;
            const mesh = new THREE.Mesh();
            mesh.geometry.addEventListener('dispose', () => (freed += 1));
            scene.add(mesh);
          }
          return { scene, animations: [] } as never;
        },
      },
    });
  const rtA = makeRt();
  const rtB = makeRt();
  try {
    const url = 'https://example.test/grid.world.json';
    const wA = await rtA.loadWorld(url, { streamSidecars: false, enableAtmosphere: false });
    const wB = await rtB.loadWorld(url, { streamSidecars: false, enableAtmosphere: false });
    const pA = wA.streamAround(new THREE.Vector3(), 200);
    const pB1 = wB.streamAround(new THREE.Vector3(), 200);
    const pB2 = wB.streamAround(new THREE.Vector3(), 200);
    assert.equal(started.length, 8);
    rtA.dispose();
    release();
    await Promise.all([pA, pB1, pB2]);
    await nextTurn();
    assert.equal(freed, 4);
    assert.equal(started.length, 13);
    assert.equal(wB.getLoadedChunks().length, 9);
    rtB.dispose();
    assert.equal(freed, 13);
  } finally {
    rtA.dispose();
    rtB.dispose();
  }
};

const testPortableWireSchemaRegistry = (): void => {
  assertValidPortableWireSchemas();
  for (const engine of ['three', 'godot', 'unity'] as const) {
    const seen = new Set<string>();
    for (const [key, rule] of Object.entries(WORLD_WATER_WIRE)) {
      const target = rule.binding?.[engine];
      if (!target) continue;
      assert.ok(!seen.has(target), `duplicate ${engine} water binding ${target} on ${key}`);
      seen.add(target);
    }
    assert.ok(seen.size >= 14, `expected water bindings for ${engine}`);
  }
  for (const [dest, rule] of Object.entries(WORLD_ATMOSPHERE_WIRE)) {
    assert.ok(rule.fromLook && rule.fromLook.length > 0, `atmosphere.${dest} missing fromLook`);
    let table: WireRegistry[string] = PORTABLE_WIRE_SCHEMAS.ResolvedLook;
    for (let i = 0; i < rule.fromLook.length; i += 1) {
      const seg = rule.fromLook[i]!;
      assert.ok(Object.hasOwn(table, seg), `atmosphere.${dest} fromLook segment ${seg} missing`);
      if (i + 1 < rule.fromLook.length) {
        const ref = table[seg]!.ref;
        assert.ok(ref && Object.hasOwn(PORTABLE_WIRE_SCHEMAS, ref), `missing ref for ${seg}`);
        table = PORTABLE_WIRE_SCHEMAS[ref as keyof typeof PORTABLE_WIRE_SCHEMAS];
      }
    }
  }
  const invalidRegistries: readonly (readonly [string, WireRegistry, RegExp])[] = [
    [
      'bounds on text',
      { Bad: { name: wireRequired('text', undefined, { max: 10 }) } },
      /numeric bounds/,
    ],
    [
      'inverted bounds',
      { Bad: { n: wireRequired('finite', undefined, { min: 5, max: 1 }) } },
      /exceeds max/,
    ],
    [
      'dangling ref',
      { Bad: { child: wireRequired('record', undefined, { ref: 'Missing' }) } },
      /not found/,
    ],
    [
      'dangling items',
      { Bad: { list: wireRequired('list', undefined, { items: 'Missing' }) } },
      /not found/,
    ],
    [
      'dangling values',
      { Bad: { map: wireRequired('record', undefined, { values: 'Missing' }) } },
      /not found/,
    ],
    [
      'ref on list',
      { Bad: { x: wireRequired('list', undefined, { ref: 'Bad' }) } },
      /ref requires/,
    ],
    [
      'items on record',
      { Bad: { x: wireRequired('record', undefined, { items: 'Bad' }) } },
      /items requires/,
    ],
    [
      'nonEmpty on text',
      { Bad: { x: wireRequired('text', undefined, { nonEmpty: true }) } },
      /list constraints/,
    ],
    ['empty enum', { Bad: { x: wireRequired('enum', []) } }, /enum rule/],
    [
      'unpaired discriminant',
      { Bad: { x: wireRequired('record', undefined, { discriminant: 'kind' }) } },
      /paired/,
    ],
    [
      'dangling variant',
      {
        Bad: {
          x: wireRequired('record', undefined, { discriminant: 'k', variants: { a: 'Nope' } }),
        },
      },
      /variant 'a'/,
    ],
  ];
  for (const [label, reg, pattern] of invalidRegistries) {
    const err = wireRegistryError(reg);
    assert.ok(err !== null && pattern.test(err), `${label}: got ${String(err)}`);
  }
};

const run = async (): Promise<void> => {
  testPortableWireSchemaRegistry();
  await testInitialQuality();
  await testThreeSdkRejects();
  await testFetchManifestRejects();
  await testSdkDecodesHeightBins();
  await testRenderCoreChunkUrlsUseWorldChunkFile();
  await testThreeSdkRejectsTruncatedHeightBin();
  await testWorldStreamBackoff();
  await testScheduledCommits();
  console.log('worldwireload: wire validation, height bins, backoff & scheduled commits ok');
};

registerTest(run());
