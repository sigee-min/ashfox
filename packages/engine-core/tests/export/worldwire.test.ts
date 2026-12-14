import { testTable } from '../support/atlas';
import type { GltfNode, GltfMesh } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { type InstancedWorldProp } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { compileShowcaseWorld } from '../support/showworld';
import assert from 'node:assert/strict';
import { buildGodotWire } from '../../src/sdk/godot/worldWire';
import { testCamera } from '../support/worldatmo';
import { bindings } from '../support/nativewire/godot';
import { executeWire } from '../support/nativewire/source';
import { ambienceValidator, worldRecords } from '../support/nativewire/ambwire';
import { generateRuntimeSdk } from '../../src';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import {
  WORLD_CHUNK_WIRE,
  WORLD_HEIGHT_BIN_WIRE,
  WORLD_MANIFEST_SCHEMA_VERSION,
  WORLD_MANIFEST_WIRE,
  WORLD_TIME_STAGES,
  decodeWorldHeightBin,
  readWorldManifest,
  worldChunkFile,
  type WorldHeightBinFormat,
} from '../../src/export/targets/gltf/world/worldManifest';
import { parseWorldSource } from '../../src/project/world';
import { ambienceFixture, ambienceManifestCases } from '../support/worldcases';
import { compileWithStdLook } from '../support/look';

// #300 A4: one fail-closed `.world.json` wire schema shared by the exporter, render-core, the
// site build and every engine SDK, plus the explicit little-endian `.height.bin` decoder.
const SOURCE = `ashfox 1
world wire_vale {
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 7;
  }
  region central {
    landform = basin;
    at = (0, 0);
    radius = 60;
    elevation = 40;
    climate = temperate;
    blend = 12;
  }
}`;

const bundle = buildWorldGltfBundle(compileWithStdLook(parseWorldSource(SOURCE, 'wire.ashfox')));
const exported = JSON.parse(bundle.manifestJson) as Record<string, unknown>;

type Doc = Record<string, unknown>;
const clone = (): Doc => structuredClone(exported);
const withField = (key: string, value: unknown): Doc => ({ ...clone(), [key]: value });
const without = (key: string): Doc => {
  const doc = clone();
  delete doc[key];
  return doc;
};
const withBin = (patch: Doc, drop?: string): Doc => {
  const heightBin: Doc = { ...(exported.heightBin as Doc), ...patch };
  if (drop) delete heightBin[drop];
  return withField('heightBin', heightBin);
};
const rejects = (doc: unknown, pattern: RegExp, label: string): void => {
  assert.throws(() => readWorldManifest(doc), pattern, label);
};

const testExportRoundtrip = (): void => {
  const manifest = readWorldManifest(exported);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.chunkSize * manifest.chunksPerAxis, manifest.size);
  assert.equal(manifest.chunks.length, manifest.chunksPerAxis ** 2);
  const fmt = manifest.heightBin;
  for (const chunk of bundle.chunks) {
    const field = decodeWorldHeightBin(chunk.heightBinBytes, fmt);
    assert.equal(field.heights.length, fmt.samplesPerAxis ** 2);
    assert.equal(field.spacing, fmt.spacing);
    for (const h of field.heights) {
      assert.ok(h >= fmt.decodeMin - 1e-3 && h <= fmt.decodeMax + 1e-3, `height ${h} in range`);
    }
  }
  const keys = Object.keys(exported);
  assert.deepEqual(
    keys.filter((key) => !Object.hasOwn(WORLD_MANIFEST_WIRE, key)),
    [],
    'every exported top-level field is declared by the wire schema',
  );
};

const testEnvelopeRejections = (): void => {
  rejects(null, /manifest must be an object/, 'null');
  rejects([exported], /manifest must be an object/, 'array');
  rejects(
    withField('schemaVersion', 2),
    /manifest\.schemaVersion is not a valid const/,
    'wrong number',
  );
  rejects(withField('schemaVersion', '1'), /schemaVersion/, 'string version');
  rejects(without('schemaVersion'), /missing required field 'schemaVersion'/, 'no version');
  rejects(withField('id', ''), /manifest\.id is not a valid text/, 'empty id');
  rejects(withField('legacyGrid', 4), /unknown field 'legacyGrid'/, 'unknown top-level key');
  rejects(withField('textureFiles', ['a.png', 3]), /textureFiles is not a valid texts/, 'texts');
  rejects(withField('worldState', []), /worldState is not a valid record/, 'section kind');
};

const testGridRejections = (): void => {
  for (const key of ['size', 'chunkSize', 'chunksPerAxis', 'seaLevel', 'heightMin', 'chunks']) {
    rejects(without(key), new RegExp(`missing required field '${key}'`), `missing ${key}`);
  }
  rejects(withField('chunksPerAxis', 0), /chunksPerAxis is not a valid count/, 'zero axis');
  rejects(withField('chunksPerAxis', 1.5), /chunksPerAxis is not a valid count/, 'fractional');
  rejects(withField('chunkSize', -64), /chunkSize is not a valid positive/, 'negative chunk');
  rejects(withField('size', Number.NaN), /size is not a valid positive/, 'NaN size');
  rejects(withField('chunksPerAxis', 4), /does not equal size/, 'grid mismatch');
  rejects(withField('heightMax', -1e6), /heightMax is below heightMin/, 'inverted heights');
};

const testHeightBinRejections = (): void => {
  rejects(without('heightBin'), /missing required field 'heightBin'/, 'no heightBin');
  rejects(withField('heightBin', 'u16'), /heightBin is not a valid record/, 'heightBin kind');
  rejects(withBin({ layout: 'column_top_f32' }), /heightBin\.layout is not a valid const/, 'f32');
  rejects(withBin({ endian: 'big' }), /heightBin has unknown field 'endian'/, 'unknown bin key');
  for (const key of Object.keys(WORLD_HEIGHT_BIN_WIRE)) {
    rejects(withBin({}, key), new RegExp(`heightBin is missing required field '${key}'`), key);
  }
  rejects(withBin({ spacing: 0 }), /heightBin\.spacing is not a valid positive/, 'spacing');
  rejects(withBin({ decodeMax: -1e6 }), /decodeMax must exceed decodeMin/, 'decode span');
};

const testChunkRejections = (): void => {
  const chunks = exported.chunks as Doc[];
  rejects(withField('chunks', [...chunks, chunks[0]]), /duplicates chunk \(0, 0\)/, 'duplicate');
  rejects(withField('chunks', [{ ...chunks[0], cx: 2 }]), /outside the grid/, 'out of grid');
  rejects(withField('chunks', [{ ...chunks[0], cz: -1 }]), /chunks\[0\]\.cz/, 'negative cz');
  rejects(withField('chunks', [{ cz: 0 }]), /chunks\[0\] is missing required field 'cx'/, 'cx');
  rejects(withField('chunks', [7]), /chunks\[0\] must be an object/, 'chunk kind');
};

// #300 P2: one time-stage list and one chunk sidecar path authority for every reader.
const withState = (patch: Doc): Doc => ({
  ...clone(),
  worldState: { ...(exported.worldState as Doc), ...patch },
});

const testTimeStages = (): void => {
  assert.deepEqual(WORLD_TIME_STAGES, ['dawn', 'noon', 'golden_hour', 'night']);
  const state = exported.worldState as { defaultStage: string; timeStages: Doc[] };
  assert.ok(
    WORLD_TIME_STAGES.some((stage) => stage === state.defaultStage),
    'exported default',
  );
  assert.deepEqual(
    state.timeStages.map((t) => t.stage),
    WORLD_TIME_STAGES,
    'exporter emits the canonical stage order',
  );
  rejects(withState({ defaultStage: 'dusk' }), /defaultStage is not a time stage/, 'dusk');
  rejects(withState({ defaultStage: 3 }), /defaultStage is not a time stage/, 'numeric');
  rejects(withState({ timeStages: {} }), /timeStages must be a list/, 'stage list kind');
  const stages = [...state.timeStages, { ...state.timeStages[0], stage: 'midnight' }];
  rejects(withState({ timeStages: stages }), /timeStages\[4\]\.stage is not/, 'unknown');
  rejects(withState({ timeStages: [7] }), /timeStages\[0\]\.stage is not/, 'entry kind');
  assert.equal(readWorldManifest(withState({ timeStages: [] })).id, exported.id, 'empty list');
};

const testChunkFiles = (): void => {
  assert.equal(worldChunkFile(1, 0, 'height'), 'chunks/c_1_0.height.bin');
  for (const chunk of bundle.chunks) {
    const { cx, cz } = chunk;
    assert.equal(chunk.glbPath, worldChunkFile(cx, cz, 'glb'));
    assert.equal(chunk.heightBinPath, worldChunkFile(cx, cz, 'height'));
    assert.equal(chunk.navBinPath, worldChunkFile(cx, cz, 'nav'));
    assert.equal(chunk.metaPath, worldChunkFile(cx, cz, 'meta'));
  }
};

const testHeightBinDecoding = (): void => {
  const fmt: WorldHeightBinFormat = {
    layout: 'column_top_u16',
    samplesPerAxis: 1,
    spacing: 2,
    decodeMin: 0,
    decodeMax: 65535,
  };
  // 0x0102 little-endian is 258; a native or big-endian read would yield 513.
  const field = decodeWorldHeightBin(new Uint8Array([0x02, 0x01]), fmt);
  assert.ok(field.heights instanceof Float32Array);
  assert.equal(field.heights[0], 258);
  const offset = new Uint8Array([0xff, 0x02, 0x01]).subarray(1);
  assert.equal(decodeWorldHeightBin(offset, fmt).heights[0], 258, 'honours byteOffset');
  assert.throws(() => decodeWorldHeightBin(new Uint8Array(3), fmt), /holds 3 bytes, expected 2/);
  assert.throws(() => decodeWorldHeightBin(new Uint8Array(0), fmt), /expected 2/);
};

const wireKeys = (): readonly string[] => [
  ...Object.keys(WORLD_MANIFEST_WIRE),
  ...Object.keys(WORLD_HEIGHT_BIN_WIRE),
  ...Object.keys(WORLD_CHUNK_WIRE),
];

const testSdkProjections = (): void => {
  const three = generateRuntimeSdk('three')[0]!.content;
  assert.match(three, /export const readWorldManifest = /);
  assert.match(three, /export const decodeWorldHeightBin = /);
  assert.match(three, /readWorldManifest\(rawManifest\)/, 'Three loadWorld validates first');
  assert.doesNotMatch(three, /decodeAshfoxHeightField|AshfoxWorldHeightBinFormat/);
  const godot = generateRuntimeSdk('godot').find((f) => f.fileName === 'ashfox_runtime.gd')!;
  const unity = generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')!;
  assert.match(godot.content, /class AshfoxWorldWire:/);
  assert.match(godot.content, /AshfoxWorldWire\.manifest_error\(data\)/);
  assert.match(godot.content, /const MANIFEST := \{"schemaVersion":\["const",true,1\]/);
  assert.match(godot.content, /const HEIGHT_BIN := \{"layout":\["const",true,"column_top_u16"\]/);
  assert.match(unity.content, /public static class AshfoxWorldWire/);
  assert.match(unity.content, /AshfoxWorldWire\.ManifestError\(worldJson, out var document\)/);
  assert.match(unity.content, /\("schemaVersion", "const", true, 1d\)/);
  assert.ok(
    unity.content.includes(
      `public int schemaVersion = ${WORLD_MANIFEST_SCHEMA_VERSION}; public string id`,
    ),
  );
  assert.match(godot.content, /const TIME_STAGES := \["dawn","noon","golden_hour","night"\]/);
  assert.match(godot.content, /_stages_error\(doc\["worldState"\]\)/);
  assert.match(unity.content, /TimeStages = \{ "dawn", "noon", "golden_hour", "night" \}/);
  assert.match(unity.content, /StagesError\(worldState\)/);
  assert.doesNotMatch(unity.content, /stage = "golden_hour"/, 'no default stage literal');
  assert.match(three, /worldChunkFile\(cx, cz, 'height'\)/, 'Three resolves sidecars via spec');
  for (const content of [godot.content, unity.content]) {
    assert.doesNotMatch(content, /@ashfox:world-wire|@ashfox:wire-(start|end)/, 'markers consumed');
    assert.doesNotMatch(content, /get\("chunkSize", 64\.0\)|get\("size", 256\.0\)/, 'no guesses');
    for (const key of wireKeys()) assert.ok(content.includes(`"${key}"`), `projects ${key}`);
  }
};

const testAmbienceParity = (): void => {
  for (const { label, json, diagnostic } of ambienceManifestCases) {
    const doc: unknown = JSON.parse(json);
    if (diagnostic) rejects(doc, diagnostic, label);
    else assert.doesNotThrow(() => readWorldManifest(doc), label);
  }
};

testAmbienceParity();
testExportRoundtrip();
testEnvelopeRejections();
testGridRejections();
testHeightBinRejections();
testChunkRejections();
testTimeStages();
testChunkFiles();
testHeightBinDecoding();
testSdkProjections();

function testGodotAmbienceIndex(): void {
  const check = ambienceValidator(buildGodotWire());
  const { base, bed, enclosure } = ambienceFixture;
  const presets = { river_flow: { layers: [] } };
  const late = 'ambience.presets.river_flow.layers must not be empty';
  for (const n of [32, 64]) {
    const ids = Array.from({ length: n }, (_, i) => i);
    const graph = ids.map((i) => ({ ...enclosure, adjacent: ids.filter((j) => j !== i) }));
    const dense = { ...base, enclosures: graph };
    const probes = 2 * n * (n - 1); // One duplicate check and one reciprocal check per edge.
    assert.deepEqual(check(dense), { error: null, probes, boxes: 0 });
    assert.deepEqual(check({ ...dense, presets }), { error: late, probes, boxes: 0 });
    graph[n - 1]!.adjacent.pop();
    assert.equal(
      check({ ...dense, presets }).error,
      `ambience.enclosures[${n - 2}].adjacent is asymmetric`,
    );
    graph[n - 1]!.adjacent.push(0);
    assert.equal(
      check(dense).error,
      `ambience.enclosures[${n - 1}].adjacent contains a duplicated index`,
    );

    for (const axis of [0, 1, 2]) {
      const point = (x: number) => [0, 1, 2].map((a) => (a === axis ? x : 0));
      const enclosures = ids
        .map((i) => ({ ...enclosure, min: point(i * 4), max: point(i * 4 + 2) }))
        .reverse();
      const beds = ids.map((i) => ({ ...bed, min: point(i * 4 + 3), max: point(i * 4 + 3.5) }));
      const sparse = { ...base, enclosures, beds };
      const valid = check(sparse);
      assert.equal(valid.error, null);
      assert.ok(valid.boxes > 0 && valid.boxes <= n * (1 + 2 * Math.log2(n)));
      assert.deepEqual(check({ ...sparse, presets }), { ...valid, error: late });
      for (const [lo, hi] of [
        [2, 3],
        [1, 1.5],
        [-1, 5],
      ] as const) {
        const hit = { ...bed, min: point(lo), max: point(hi) };
        const bad = { ...sparse, beds: [beds[0], hit, { ...bed, stageMask: 16 }], presets };
        assert.equal(check(bad).error, 'ambience.beds[1] overlaps indoor ambience.enclosures');
        assert.equal(
          check({ ...bad, emitters: [], presets: {}, beds: [hit] }).error,
          'ambience.presets is missing used preset river_flow',
        );
      }
    }
  }
}
testGodotAmbienceIndex();

function testClosedCameraFields(): void {
  const source = buildGodotWire();
  const rules = JSON.parse(source.match(/^\tconst CAMERA := (.+)$/m)![1]!);
  const { camera } = testCamera();
  let visits = 0;
  const validate = executeWire(
    worldRecords(source),
    {
      ...bindings,
      rules,
      gd_keys: () => assert.fail('Closed record validation copied a key array'),
      gd_has: (container: unknown, key: string) => {
        if (container === rules) visits++;
        return bindings.gd_has(container, key);
      },
    },
    'AshfoxWorldWire._record_error(JSON.parse(json), rules, "camera", true)',
    [],
  );
  assert.equal(validate(JSON.stringify(camera)), null);
  assert.equal(
    validate(JSON.stringify({ ...camera, late: true })),
    "camera has unknown field 'late'",
  );
  for (const count of [32, 4096]) {
    const tail = Object.fromEntries(Array.from({ length: count }, (_, i) => ['extra' + i, i]));
    const json = JSON.stringify({ first: true, ...tail });
    visits = 0;
    assert.equal(validate(json), "camera has unknown field 'first'");
    assert.equal(visits, 1);
  }
}
testClosedCameraFields();
{
  const world = compileShowcaseWorld('lantern_harbor');
  const poses: InstancedWorldProp[] = world.pois.map((p) => {
    assert.equal(p.asset, 'village_lantern');
    return {
      asset: 'village_lantern',
      position: p.position,
      rotationY: (p.facingDeg * Math.PI) / 180,
      scale: p.scale,
    };
  });
  assert.equal(poses.length, 10);
  const write = (instanced: boolean) => {
    const writer = new GltfBinaryWriter();
    const nodes: GltfNode[] = [{}, {}, {}],
      meshes: GltfMesh[] = [];
    const result = appendCoalescedChunkScatter(
      poses,
      'harbor',
      writer,
      meshes,
      nodes,
      [0, 1, 2],
      { surface: testTable, solid: 0, emissive: 1 },
      world.models,
      instanced,
    );
    assert.equal(result.usesInstancing, instanced);
    const bytes = writer.toUint8Array();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const read = (id: number, index: number, axis: number) => {
      const a = writer.state.accessors[id]!;
      const b = writer.state.bufferViews[a.bufferView]!;
      assert.equal(a.componentType, 5126);
      assert.ok(index < a.count);
      const stride = b.byteStride ?? (a.type === 'VEC4' ? 16 : 12);
      return view.getFloat32(
        (b.byteOffset ?? 0) + (a.byteOffset ?? 0) + index * stride + axis * 4,
        true,
      );
    };
    return { nodes, meshes, read, count: (id: number) => writer.state.accessors[id]!.count };
  };
  const gpu = write(true),
    merged = write(false);
  // Mesh optimization can independently reorder or deduplicate each vertex stream.
  const pointKey = (x: number, y: number, z: number) =>
    [x, y, z].map((v) => Math.round(v * 1e4)).join(',');

  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-5, a + ' != ' + b);
  for (const tier of [0, 1, 2]) {
    const node = gpu.nodes[gpu.nodes[tier]!.children![0]!]!;
    const attrs = node.extensions!.EXT_mesh_gpu_instancing!.attributes;
    const mesh = merged.nodes[merged.nodes[tier]!.children![0]!]!.mesh!;
    const positions = merged.meshes[mesh]!.primitives[0]!.attributes.POSITION;
    const local = gpu.meshes[node.mesh!]!.primitives[0]!.attributes.POSITION;
    const expected = new Set<string>();
    const actual = new Set<string>();
    for (let i = 0; i < merged.count(positions); i++)
      actual.add(
        pointKey(
          merged.read(positions, i, 0),
          merged.read(positions, i, 1),
          merged.read(positions, i, 2),
        ),
      );
    poses.forEach((p, i) => {
      const c = Math.cos(p.rotationY),
        s = Math.sin(p.rotationY);
      close(gpu.read(attrs.ROTATION!, i, 1), Math.sin(p.rotationY / 2));
      close(gpu.read(attrs.ROTATION!, i, 3), Math.cos(p.rotationY / 2));
      for (const axis of [0, 1, 2]) {
        close(gpu.read(attrs.TRANSLATION, i, axis), p.position[axis]!);
        close(gpu.read(attrs.SCALE!, i, axis), p.scale);
      }
      for (let j = 0; j < gpu.count(local); j++) {
        const x = gpu.read(local, j, 0) * p.scale,
          y = gpu.read(local, j, 1) * p.scale,
          z = gpu.read(local, j, 2) * p.scale;
        expected.add(
          pointKey(
            Math.fround(p.position[0] + x * c + z * s),
            Math.fround(p.position[1] + y),
            Math.fround(p.position[2] + z * c - x * s),
          ),
        );
      }
    });
    assert.equal(actual.size, expected.size);
    for (const point of expected) assert.ok(actual.has(point), point);
  }
}
