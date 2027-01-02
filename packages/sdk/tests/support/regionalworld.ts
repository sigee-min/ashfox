/**
 * The one small regional world of the Chrome tests of the SDK, published by the real writer and
 * encoder, and what a page needs to load it through the public `loadWorld`.
 */
import { worldContent } from '../../../library/sdk/content/worldLife';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import { worldGenerationFiles } from '../../../asset-build/src/node/regionalBuild';
import { loadLibraryCatalog } from '../../../asset-build/src/node/stdlib';
import { environment } from '../../../library/sdk/spec/ambient';
import { evaluateStructureQuality } from '../../../engine-core/src/audit/structure/evaluate';
import { openRegionalWorld } from '../../../engine-core/src/export/targets/gltf/world/regional/open';
import {
  runBrowserModule,
  THREE_TEST_PRELUDE,
} from '../../../engine-core/tests/support/chromeHarness';
import {
  fixtureCompilerHash,
  fixtureKey,
  sharedFixtureAsync,
} from '../../../engine-core/tests/support/fixturecache';
/** What a gravel kit states for the density of its zones, its streets and its squares. */
export const STREETS = `
  export curve inner { distance = [0b]; cover = [0.6]; between = step; }
  export street lane { width = 3b; bend = 5b; grade = 0.5; headroom = 3b; setback = (0b, 2b);
    shore_limit = 1b; shore_wish = 4b; turn_cost = 4b; span = 24b; shoulder { width = 1b; surface = gravel; } junction = gravel; crossing = gravel; stair = gravel;
    steps { flight = 8b; landing = (3b, 7b); bank = gravel; } end { square = yard; size = (7b, 7b); } }
  export square yard { field = gravel; }`;

const STRUCTURES = join(__dirname, '../../../../docs/showcase/assets');
const BASIS = join(__dirname, '../../../../node_modules/three/examples/jsm/libs/basis');
const showcaseCache = new Map<string, string>();
const readShowcase = (rel: string) =>
  showcaseCache.get(rel) ??
  showcaseCache.set(rel, readFileSync(join(STRUCTURES, rel), 'utf8')).get(rel)!;
export const kilnHallSource = () => readShowcase('structures/kiln_hall.ashfox');
export const quaySource = () => readShowcase('module/quay/quay.ashfox');

export const COAST_TERRAIN = `export terrain coast { base = 7m; relief = 10m; sea = 4m; top = ground.GrassTopSurface;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export surface gravel { layer a { block = ground.GrassTopSurface; weight = 1; } }`;
export const WORLD_CORE = `terrain ground { preset = k.coast; size = (192m, 192m); }
  zone core { on = ground; scale = medium; density = k.inner; loops = 0; walk_width = 2; walk_surface = k.gravel; }
  path main { in = core; rank = local; street = k.lane; surface = k.gravel; }`;

const source = (edit: (text: string) => string, block: number) => {
  // Carve the two blocks of headroom above the cellar floor.
  const dug = edit(kilnHallSource())
    .replace('size = (17b, 24b, 14b);', 'size = (17b, 27b, 14b); origin_y = -3b;')
    .replace(
      /\}\s*$/,
      'box { from = (4b, -3b, 4b); to = (12b, -3b, 8b); block = base; } carve { from = (4b, -2b, 4b); to = (12b, -1b, 8b); } }',
    );
  return regionalSource({
    'a/kiln.ashfox': dug.replace('"../module/quay/', '"./'),
    'a/quay.ashfox': quaySource(),
    'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN}
      export structure hall = "./kiln.ashfox" { plinth = 2b; foundation = gravel; vines = []; } ${STREETS} }`,
    'a/w.ashfox': edit(`ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = ${block}m;
      eye_above = ${32 * block}m; travel = (192m, 192m); projection_scale = 16; ${WORLD_CORE}
      place homes { in = core; use = k.hall; count = 2; front = main; }
      preview gate { at = (48m, 30m, 60m); target = (0m, 10m, 0m); } }`),
  });
};

export const regionalWorkspaceConfig = (
  modules: readonly { subpath: string; path: string }[],
  entries: readonly { name: string; path: string }[] = [{ name: 'w', path: 'w.ashfox' }],
) =>
  JSON.stringify({
    libraries: [{ name: 'std' }],
    format: 'ashfox-workspace',
    version: 1,
    name: 'p',
    packages: [
      {
        name: 'p',
        root: 'a',
        manifest: { format: 'ashfox-package', version: 1, dependencies: [], entries, modules },
      },
    ],
    exports: [],
    include: ['a/*.ashfox'],
    ignore: [],
    build: { directory: 'dist' },
  });

/** A workspace of the world `a/w.ashfox` and the modules beside it, as the writer takes it. */
export const regionalSource = (
  files: Readonly<Record<string, string>>,
  replaced: ReadonlyMap<string, string> = new Map(),
): Parameters<typeof openRegionalWorld>[0] => {
  const modules = Object.keys(files)
    .filter((path) => path !== 'a/w.ashfox')
    .map((path) => path.slice(2))
    .map((path) => ({ subpath: `./${path.replace('.ashfox', '')}`, path }));
  return {
    configuration: regionalWorkspaceConfig(modules),
    files: Object.entries(files).map(([path, source]) => ({ path, source })),
    virtualLibraries: new Map([...loadLibraryCatalog(), ...replaced]),
    entryPath: 'a/w.ashfox',
    evaluateStructureAudit: evaluateStructureQuality,
  };
};

/** The world of a source, with the motions that the SDK ships. */
export const openSource = (input: Parameters<typeof openRegionalWorld>[0]) =>
  openRegionalWorld(input, worldContent());

export const openWorld = (files: Readonly<Record<string, string>>) =>
  openSource(regionalSource(files));

export interface RegionalFixture {
  /** The published files by path and size; their bytes stand in that order in `gzip`. */
  readonly files: readonly (readonly [string, number])[];
  readonly gzip: string;
  readonly transcoder: { readonly js: string; readonly wasm: string };
}

const publish = async (
  input: Parameters<typeof openRegionalWorld>[0],
): Promise<RegionalFixture> => {
  const result = await worldGenerationFiles(openSource(input), { jobs: 1 });
  const files = [...result.files, { path: 'ashfox-voxel.wasm', bytes: loadVoxelModule() }];
  const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
  return {
    files: files.map(({ path, bytes }) => [path, bytes.length] as const),
    gzip: base64(gzipSync(Buffer.concat(files.map(({ bytes }) => bytes)))),
    transcoder: {
      js: base64(readFileSync(join(BASIS, 'basis_transcoder.js'))),
      wasm: base64(readFileSync(join(BASIS, 'basis_transcoder.wasm'))),
    },
  };
};

export const publishedHall = async ({
  edit = (text: string) => text,
  block = 1,
} = {}): Promise<RegionalFixture> => {
  const input = source(edit, block);
  const read = [input.configuration, input.files, [...input.virtualLibraries!]];
  const key = fixtureKey({
    content: createHash('sha256').update(JSON.stringify(read)).digest('hex'),
    compiler: fixtureCompilerHash(),
    flags: { publish: 'regionalFixture' },
  });
  return sharedFixtureAsync(key, () => publish(input), {
    encode: (fixture) => Buffer.from(JSON.stringify(fixture)),
    decode: (bytes) => JSON.parse(bytes.toString()) as RegionalFixture,
  });
};

let made: Promise<RegionalFixture> | undefined;

// One lamp box in each hall lights the pages that read lamp shadows and glow.
export const regionalFixture = (): Promise<RegionalFixture> =>
  (made ??= publishedHall({
    edit: (text) =>
      text.replace('roof {', 'box { from = (5b, 1b, 4b); to = (7b, 3b, 5b); block = lamp; } $&'),
  }));

/**
 * Page code that goes with a `RegionalFixture` payload: `await regionalPage(fixture)` gives the
 * `fetchFn` a runtime reads the world with, the options every load takes and the files themselves.
 */
export const REGIONAL_PAGE = `
import { sha256ByteDigest } from './packages/engine-core/src/provenance/digest';
// The loader checks digests with SubtleCrypto, which a test page lacks: its origin is not secure.
if (!crypto.subtle) {
  const digest = async (_: string, data: Uint8Array) =>
    Uint8Array.from(sha256ByteDigest(new Uint8Array(data)).slice(-64).match(/[0-9a-f]{2}/g)!, (hex) => parseInt(hex, 16));
  Object.defineProperty(crypto, 'subtle', { value: { digest } });
}
import { openRegionalSource, regionalPlacements } from './packages/library/sdk/three/core/regionalSource';
async function publishedHalls(fetchFn) {
  const source = await openRegionalSource('current.json', { fetchFn });
  const {header,tiles} = source.index, records = [...tiles.values()];
  const signal = new AbortController().signal;
  const lots = await Promise.all(records.filter(t => !t.level && t.sections.placements)
    .map(t => regionalPlacements(source, t, signal))).finally(() => source.residency.dispose());
  const halls = lots.flat().filter(p => header.archetypes[p.archetype].id === 'kit.hall').map(p => {
    const pose = new THREE.Matrix4().makeRotationY(p.turn*Math.PI/2).setPosition(p.x,p.y/2,p.z);
    pose.premultiply(new THREE.Matrix4().makeScale(header.blockMeters,header.blockMeters,header.blockMeters));
    return {...p, pose, design: header.archetypes[p.archetype]};
  });
  // Mesh and brick ranges share containers. A brick read starts at a listed voxel offset.
  const packs = records.flatMap(tile => tile.voxels?.packs ?? []);
  const isBrick = (url, init) => {
    const range = new Headers(init?.headers).get('Range');
    return packs.some(({ file, ranges }) => String(url).endsWith('/' + file.path) &&
      ranges.some(({ offset }) => range?.startsWith('bytes=' + offset + '-')));
  };
  return { halls, records, isBrick };
}
const regionalPage = async (fixture: any) => {
  const bytesOf = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const unzipped = new Blob([bytesOf(fixture.gzip)]).stream().pipeThrough(new DecompressionStream('gzip'));
  const all = new Uint8Array(await new Response(unzipped).arrayBuffer());
  const files = new Map<string, Uint8Array>();
  let at = 0;
  for (const [path, size] of fixture.files) files.set(path, all.subarray(at, (at += size)));
  const blob = (b64: string, type: string) => URL.createObjectURL(new Blob([bytesOf(b64)], { type }));
  const transcoder = {
    jsUrl: blob(fixture.transcoder.js, 'text/javascript'),
    wasmUrl: blob(fixture.transcoder.wasm, 'application/wasm'),
  };
  const fetchFn = (async (url: string) => {
    const file = files.get(String(url));
    return new Response(file ? file.slice() : null, { status: file ? 200 : 404 });
  }) as typeof fetch;
  return { fetchFn, transcoder, files };
};
`;

/** Run a scene in the shared world, with its two halls at hand. */
export const runHallScene = async (scene: string): Promise<void> => {
  const fixture = await regionalFixture();
  const res = await runBrowserModule<{ ok: boolean; glErr: number }, unknown>(
    `
    import * as THREE from 'three';
    import { WetnessController } from './packages/library/sdk/spec/wetness';
    import { createAshfoxRuntime, createWorldWeatherController } from './packages/library/sdk/three/adapters/v185';
    ${THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    export async function run(p: any) {
      const { fetchFn, transcoder, files } = await regionalPage(p.fixture);
      const { halls, records } = await publishedHalls(fetchFn);
      const hallBox = (root: THREE.Object3D, slot = 0) => {
        const {pose, design: {bounds: {min,max}}} = halls[slot];
        root.updateWorldMatrix(true,false);
        return new THREE.Box3(new THREE.Vector3(...min),new THREE.Vector3(...max)).applyMatrix4(pose.clone().premultiply(root.matrixWorld));
      };
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(64, 64, false);
      const gl = renderer.getContext();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
      { const ws = new THREE.Scene(), wb = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); ws.add(wb); renderer.render(ws, cam); wb.geometry.dispose(); wb.material.dispose(); }
      const baseTex = renderer.info.memory.textures, baseGeo = renderer.info.memory.geometries;
      const renderSum = (scene: THREE.Scene, c: THREE.Camera) => {
        renderer.setClearColor(0x000000, 1); renderer.render(scene, c);
        const px = new Uint8Array(64 * 64 * 4);
        gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let lit = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i]! + px[i + 1]! + px[i + 2]! > 0) lit += 1;
        return { lit, px };
      };
      const mount = async (rt: ReturnType<typeof createAshfoxRuntime>, over: Record<string, unknown> = {}) => {
        const world = await rt.loadWorld('current.json', { transcoder, enableAtmosphere: false, lighting: { maxLights: 2, shadowLights: 0 }, ...over });
        cam.position.set(48, 30, 60); cam.lookAt(0, 10, 0); cam.updateMatrixWorld(true);
        await world.streamAround(cam);
        return world;
      };
      try {
        ${scene}
        eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked GPU textures');
        eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked GPU geometries');
        return { ok: true, glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
    `,
    { fixture, clearProfile: environment.profiles.clear },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0);
};
