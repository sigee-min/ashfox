import assert from 'node:assert/strict';
import * as THREE from 'three';
import { POM_BOUNDS_ATTRIBUTE } from '../../../library/sdk/spec/surface';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../library/sdk/spec/look';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { worldChunkFile } from '../../src/exports/worldSdk';
import { loadWorldFromManifestUrl } from '../../../render-core/src/worldLoader';

// #300 A4: the Three.js SDK and render-core world loaders validate the canonical wire schema
// before fetching any horizon, chunk or height bin, and reject corrupt `.height.bin` sidecars.
const VALID = {
  schemaVersion: 1,
  id: 'wire_world',
  size: 128,
  chunkSize: 64,
  chunksPerAxis: 2,
  seaLevel: 0,
  heightMin: 0,
  heightMax: 16,
  horizonFile: 'world_horizon.glb',
  heightBin: {
    layout: 'column_top_u16',
    samplesPerAxis: 2,
    spacing: 32,
    decodeMin: 0,
    decodeMax: 16,
  },
  chunks: [
    { cx: 0, cz: 0, boundsMin: [-64, 0, -64], boundsMax: [0, 16, 0], heightMin: 0, heightMax: 16 },
  ],
};

type Doc = Record<string, unknown>;
const INVALID: readonly (readonly [string, Doc, RegExp])[] = [
  ['wrong version', { ...VALID, schemaVersion: 2 }, /schemaVersion/],
  ['implicit grid', { ...VALID, chunksPerAxis: undefined }, /chunksPerAxis/],
  ['missing heightBin', { ...VALID, heightBin: undefined }, /heightBin/],
  ['duplicate chunk', { ...VALID, chunks: [...VALID.chunks, ...VALID.chunks] }, /duplicates/],
];

/** `JSON.stringify` drops `undefined`, turning the overrides above into missing fields. */
const wire = (doc: Doc): Doc => JSON.parse(JSON.stringify(doc)) as Doc;

const withFetch = async (
  respond: (url: string) => Response,
  run: () => Promise<void>,
): Promise<void> => {
  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => respond(String(url));
  try {
    await run();
  } finally {
    globalThis.fetch = prev;
  }
};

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

const testRenderCoreRejects = async (): Promise<void> => {
  let glbLoads = 0;
  const loadGlb = async () => {
    glbLoads += 1;
    return { scene: new THREE.Group() };
  };
  for (const [label, doc, pattern] of INVALID) {
    let binFetches = 0;
    await withFetch(
      (url) => {
        if (url.endsWith('.height.bin')) binFetches += 1;
        return new Response(JSON.stringify(wire(doc)));
      },
      async () => {
        await assert.rejects(
          loadWorldFromManifestUrl('https://example.test/w.world.json', { loadGlb }),
          pattern,
          label,
        );
      },
    );
    assert.equal(binFetches, 0, `${label}: no height bin is fetched`);
  }
  assert.equal(glbLoads, 0, 'no GLB is loaded for a rejected manifest');
};

const testRenderCoreDecodesHeightBins = async (): Promise<void> => {
  const respond = (bin: Uint8Array<ArrayBuffer>) => (url: string) =>
    url.endsWith('.height.bin') ? new Response(bin) : new Response(JSON.stringify(VALID));
  const opts = { loadGlb: async () => ({ scene: new THREE.Group() }) };
  // Four little-endian u16 samples: 0, 65535, 0x0100 (256) and 0x0001 (1).
  const bin = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x01, 0x01, 0x00]);
  await withFetch(respond(bin), async () => {
    const loaded = await loadWorldFromManifestUrl('https://example.test/w.world.json', opts);
    const field = loaded.heightBins.get('0_0');
    assert.ok(field?.heights instanceof Float32Array, 'height bins decode to metres');
    assert.deepEqual(
      Array.from(field.heights),
      [0, 16, (256 / 65535) * 16, (1 / 65535) * 16].map(Math.fround),
    );
    assert.equal(field.spacing, 32);
  });
  await withFetch(respond(new Uint8Array(6)), async () => {
    await assert.rejects(
      loadWorldFromManifestUrl('https://example.test/w.world.json', opts),
      /height bin holds 6 bytes, expected 8/,
      'a truncated height bin fails the load',
    );
  });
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
  const rafState = globalThis as {
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  const prevRaf = rafState.requestAnimationFrame;
  const prevCancelRaf = rafState.cancelAnimationFrame;
  let nextRafId = 1;
  const cancelledRafs = new Set<number>();
  rafState.requestAnimationFrame = (cb) => {
    const id = nextRafId;
    nextRafId += 1;
    queueMicrotask(() => {
      if (!cancelledRafs.has(id)) cb(0);
    });
    return id;
  };
  rafState.cancelAnimationFrame = (id) => {
    cancelledRafs.add(id);
  };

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
      enablePost: false,
    });
    const baseChildren = world.root.children.length;

    await assert.rejects(
      world.loadChunk(0, 0),
      /height bin holds 6 bytes, expected 8/,
      'truncated height bin rejects loadChunk',
    );
    assert.equal(world.root.children.length, baseChildren, 'rejected chunk adds nothing to root');
    assert.equal(world.root.getObjectByName('c_0_0'), undefined, 'no c_0_0 node leaked into root');
    assert.equal(world.getLoadedChunks().length, 0, 'rejected chunk is not recorded as loaded');

    const chunk1 = await world.loadChunk(1, 0);
    assert.ok(chunk1?.heightField, 'commit queue keeps processing a subsequent valid chunk');
    assert.deepEqual(
      Array.from(chunk1.heightField.heights),
      [0, 16, (256 / 65535) * 16, (1 / 65535) * 16].map(Math.fround),
    );
    assert.ok(world.root.getObjectByName('c_1_0'), 'valid chunk commits to root');

    corruptChunk0 = false;
    const retried = await world.loadChunk(0, 0);
    assert.ok(
      retried?.heightField,
      'cleared inFlight allows retrying the previously rejected chunk',
    );
    assert.ok(world.root.getObjectByName('c_0_0'), 'retried chunk commits to root');
  } finally {
    runtime.dispose();
    if (prevRaf === undefined) delete rafState.requestAnimationFrame;
    else rafState.requestAnimationFrame = prevRaf;
    if (prevCancelRaf === undefined) delete rafState.cancelAnimationFrame;
    else rafState.cancelAnimationFrame = prevCancelRaf;
  }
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
  await withFetch(
    (url) => {
      seenFetches.push(url);
      if (url.includes(`${worldCase.id}.world.json`)) return new Response(JSON.stringify(doc));
      if (worldCase.missingHeightKey && url.includes(worldCase.missingHeightKey)) {
        return new Response(null, { status: 404 });
      }
      return new Response(validBin);
    },
    async () => {
      const loaded = await loadWorldFromManifestUrl(worldCase.manifestUrl, {
        viewRadius: 1000,
        loadGlb: async (url) => {
          seenGlbs.push(url);
          return { scene: new THREE.Group() };
        },
      });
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
        seenFetches.filter((u) => u.includes('/chunks/')).sort(),
        expectedHeights.slice().sort(),
        `${worldCase.id}: chunk height-bin fetch URLs derive from worldChunkFile`,
      );
      const expectedBinCount = worldCase.missingHeightKey
        ? worldCase.coords.length - 1
        : worldCase.coords.length;
      assert.equal(loaded.heightBins.size, expectedBinCount);
    },
  );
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

const run = async (): Promise<void> => {
  await testInitialQuality();
  await testThreeSdkRejects();
  await testRenderCoreRejects();
  await testRenderCoreDecodesHeightBins();
  await testRenderCoreChunkUrlsUseWorldChunkFile();
  await testThreeSdkRejectsTruncatedHeightBin();
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
