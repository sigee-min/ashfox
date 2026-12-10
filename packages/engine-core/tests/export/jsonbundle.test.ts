import assert from 'node:assert/strict';
import { type BinaryLike, createHash, Hash } from 'node:crypto';

import { bundleHashOf } from '../../../asset-build/src/bundle/receipt';
import * as assetBuildDigest from '../../../asset-build/src/shared/digest';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { canonicalJsonString } from '../../src/canonicalJson';
import { adaptProjectForExport } from '../../src/export/adapter';
import { createCompactJsonExportFile } from '../../src/export/json';
import { createExportBundle, verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
import type { AxisCubeNode, ProjectDocument } from '../../src/model';
import { readExportAdapterInput } from '../../src/project/exportInput';
import {
  registerSha256ByteHasher,
  sha256ByteDigest,
  sha256Digest,
  sha256Utf8Summary,
} from '../../src/provenance/digest';
import { exportProject } from './fixture';

const deliveryJson = assetBuildDigest.json;

const nodeSha256 = (text: string): { sha256: string; byteLength: number } => ({
  sha256: `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
  byteLength: Buffer.byteLength(text, 'utf8'),
});

const nodeSha256Bytes = (bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const withEncodeGuard = <T>(fn: () => T): T => {
  const originalEncode = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function encodeGuard(): never {
    throw new Error('Unexpected full-buffer TextEncoder.prototype.encode call');
  };
  try {
    return fn();
  } finally {
    TextEncoder.prototype.encode = originalEncode;
  }
};

const withBoundedNodeHashGuard = <T>(
  maxChunkBytes: number,
  fn: () => T,
): { readonly result: T; readonly updateCalls: number; readonly maxBytesSeen: number } => {
  const originalUpdate = Hash.prototype.update;
  const invokeBinaryUpdate: (this: Hash, input: NodeJS.ArrayBufferView) => Hash = originalUpdate;
  let updateCalls = 0;
  let maxBytesSeen = 0;
  const guardedUpdate: typeof Hash.prototype.update = function guardedHashUpdate(
    this: Hash,
    data: BinaryLike,
  ): Hash {
    if (typeof data === 'string') {
      assert.fail('Unexpected full-string Hash.prototype.update(text, encoding) call');
    }
    assert.ok(
      data.byteLength <= maxChunkBytes,
      `Expected bounded Hash.update chunk <= ${maxChunkBytes} bytes, got ${data.byteLength}`,
    );
    updateCalls += 1;
    if (data.byteLength > maxBytesSeen) maxBytesSeen = data.byteLength;
    return invokeBinaryUpdate.call(this, data);
  };
  Hash.prototype.update = guardedUpdate;
  try {
    return { result: withEncodeGuard(fn), updateCalls, maxBytesSeen };
  } finally {
    Hash.prototype.update = originalUpdate;
  }
};

const BOUNDARY_SAMPLES = [
  '',
  'a'.repeat(55),
  'a'.repeat(56),
  'a'.repeat(63),
  'a'.repeat(64),
  'a'.repeat(128),
  'a'.repeat(1024),
  'a'.repeat(1023) + '\u{1F680}' + 'b'.repeat(100), // 4-byte surrogate pair spanning 1024-char chunk boundary
  'a'.repeat(1023) + '\uD800' + 'x', // lone high surrogate at chunk boundary
  'a'.repeat(1023) + '\uD800\uD83D\uDE80', // lone high surrogate immediately before valid surrogate pair at chunk boundary
  'a'.repeat(1024) + '\uDC00' + 'y', // lone low surrogate right after chunk boundary
  '용'.repeat(1500) + '\u{1F98A}'.repeat(300), // multi-chunk multi-byte UTF-8
  'ashfox-한글-😀-'.repeat(4096), // large mixed Unicode multi-chunk payload (~77 KiB UTF-8)
];

const BYTE_SAMPLES: readonly Uint8Array[] = [
  new Uint8Array(0),
  new Uint8Array([0x61]),
  Uint8Array.from({ length: 55 }, (_, i) => i & 0xff),
  Uint8Array.from({ length: 56 }, (_, i) => (i * 3) & 0xff),
  Uint8Array.from({ length: 64 }, (_, i) => (i * 7) & 0xff),
  Uint8Array.from({ length: 128 }, (_, i) => (i * 11) & 0xff),
  Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31 + 17) & 0xff),
  Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1]).subarray(2, 7),
];

const SAMPLE_RECEIPT = {
  format: 'ashfox-build-receipt',
  version: 1,
  bundle: 'demo',
  entries: ['hero', 'prop'],
  sourceHash: 'abc123',
};
const SAMPLE_SNAPSHOT = {
  configuration: { build: { directory: 'dist' } },
  files: [
    { path: 'hero.ashfox', content: 'ashfox 1\nmodel hero {}' },
    { path: 'notes.txt', content: '한글-😀-snapshot' },
  ],
};

const verifyDigestParity = (mode: 'portable' | 'node'): void => {
  for (const sample of BOUNDARY_SAMPLES) {
    const expected = nodeSha256(sample);
    const expectedBare = expected.sha256.slice(7);
    if (mode === 'portable') {
      withEncodeGuard(() => {
        assert.deepEqual(sha256Utf8Summary(sample), expected);
        assert.equal(sha256Digest(sample), expected.sha256);
        assert.equal(assetBuildDigest.digest(sample), expectedBare);
      });
      continue;
    }
    const summaryRun = withBoundedNodeHashGuard(4096, () => sha256Utf8Summary(sample));
    assert.deepEqual(summaryRun.result, expected);
    const bareRun = withBoundedNodeHashGuard(4096, () => assetBuildDigest.digest(sample));
    assert.equal(bareRun.result, expectedBare);
    assert.equal(sha256Digest(sample).slice(7), bareRun.result);
    if (sample.length > 0) {
      assert.ok(
        summaryRun.updateCalls >= 1 && bareRun.updateCalls >= 1,
        'Node digest must use OpenSSL',
      );
    }
  }
  for (const bytes of BYTE_SAMPLES) {
    const expected = nodeSha256Bytes(bytes);
    assert.equal(sha256ByteDigest(bytes), expected);
    assert.equal(assetBuildDigest.digest(bytes), expected.slice(7));
  }
};

const buildLargeJavaDocument = (base: ProjectDocument, cubeCount: number): ProjectDocument => {
  const templateCube = Object.values(base.scene.nodes).find(
    (node): node is AxisCubeNode => node.kind === 'cube' && node.geometryMode === 'axis-box',
  );
  assert.ok(templateCube, 'fixture must contain an axis-box template cube');
  const nodes: Record<string, ProjectDocument['scene']['nodes'][string]> = { ...base.scene.nodes };
  const addedIds: string[] = [];
  for (let index = 0; index < cubeCount; index += 1) {
    const id = `cube_bulk_${String(index).padStart(4, '0')}`;
    const x = (index % 8) * 2 - 7;
    const y = Math.floor(index / 64) * 2;
    const z = (Math.floor(index / 8) % 8) * 2 - 7;
    nodes[id] = {
      ...templateCube,
      id,
      name: id,
      parentId: null,
      transform: {
        ...templateCube.transform,
        position: [x, y, z],
      },
      bounds: {
        from: [x, y, z],
        to: [x + 1, y + 1, z + 1],
      },
    };
    addedIds.push(id);
  }
  return {
    ...base,
    scene: {
      ...base.scene,
      roots: [...base.scene.roots, ...addedIds],
      nodes,
    },
  };
};

// Wire writers validate raw data, not the broader fingerprint projection.
{
  const write = (value: unknown) => createCompactJsonExportFile('model', 'wire.json', value).text;
  const shared = { 'z"': true, 'a\\': '\n\ud800' };
  const payload = { z: shared, '2': null, '10': [0, false, shared] };
  const expected =
    '{"10":[0,false,{"a\\\\":"\\n\\ud800","z\\"":true}],"2":null,"z":{"a\\\\":"\\n\\ud800","z\\"":true}}';
  assert.equal(write(payload), expected);
  assert.equal(write({ '10': payload['10'], z: shared, '2': null }), expected);
  assert.equal(deliveryJson(payload), expected + '\n');
  assert.deepEqual(JSON.parse(expected), payload);

  for (const value of [
    null,
    false,
    '',
    1e100,
    [],
    [null, true],
    Array.from({ length: 16 }, (_, i) => i),
    Array.from({ length: 17 }, (_, i) => i),
  ]) {
    const text = write(value);
    assert.equal(text, canonicalJsonString(value), 'valid fingerprint and wire bytes must agree');
    assert.equal(deliveryJson(value), text + '\n');
    assert.deepEqual(JSON.parse(text), value);
  }
  assert.equal(write(-0), '0');
  assert.equal(
    write(Object.freeze(Object.assign(Object.create(null), { b: 2, a: 1 }))),
    '{"a":1,"b":2}',
  );
  const decoratedArray = Object.assign([1, 2], {
    toJSON: () => assert.fail('wire JSON must serialize array slots rather than run toJSON'),
  });
  assert.equal(write(decoratedArray), '[1,2]');
  assert.equal(deliveryJson(decoratedArray), '[1,2]\n');
  const decoratedRecord = Object.defineProperty(
    { a: 1, [Symbol('ignored')]: undefined },
    'hidden',
    {
      value: undefined,
    },
  );
  assert.equal(write(decoratedRecord), '{"a":1}');
}

{
  const cycle: { child?: object } = {};
  cycle.child = cycle;
  const accessor = Object.defineProperty({}, 'value', {
    enumerable: true,
    get: () => assert.fail('wire validation must not invoke accessors'),
  });
  const sparse = Array<number>(2);
  sparse[1] = 1;
  const invalidValues = [
    undefined,
    { optional: undefined },
    [undefined],
    [...Array<number>(16).fill(0), undefined],
    sparse,
    1n,
    { nested: new Uint8Array([1, 2]) },
    new Date(0),
    new Map([['a', 1]]),
    Symbol('value'),
    () => 1,
    NaN,
    [Infinity],
    { nested: { number: -Infinity } },
    accessor,
    cycle,
  ];
  for (const value of invalidValues) {
    assert.throws(() => createCompactJsonExportFile('model', 'wire.json', value), {
      name: 'TypeError',
      message: /^Wire JSON/,
    });
    assert.throws(() => deliveryJson(value), { name: 'TypeError', message: /^Wire JSON/ });
  }
}

// 1. Single canonical representation and source mutation isolation.
{
  const source: { nested: { values: number[] }; label: string } = {
    label: 'alpha',
    nested: { values: [1, 2, 3] },
  };
  const file = createCompactJsonExportFile('model', 'assets/demo/models/a.json', source);
  assert.equal(Object.isFrozen(file), true);
  assert.equal('data' in file, false);
  assert.deepEqual(Object.keys(file), ['kind', 'role', 'path', 'contentType', 'text']);
  const expectedText = '{"label":"alpha","nested":{"values":[1,2,3]}}';
  assert.equal(file.text, expectedText);

  source.label = 'mutated';
  source.nested.values.push(99);
  assert.equal(file.text, expectedText, 'caller mutation must not affect JsonExportFile.text');
}

// 2. Large Java block export: no duplicate representation, zero full-buffer UTF-8 encode, byte-identical.
{
  const project = exportProject();
  const largeDoc = buildLargeJavaDocument(project.document, 180);
  const adapted = adaptProjectForExport(
    largeDoc,
    readExportAdapterInput({
      target: 'java_block',
      namespace: 'demo',
      modelPath: 'bulk_block',
    }),
  );

  const bundleA = withEncodeGuard(() => exportMinecraftJavaBlock(adapted, project.build));
  const bundleB = withEncodeGuard(() => exportMinecraftJavaBlock(adapted, project.build));

  assert.equal(
    withEncodeGuard(() => verifyExportBundleLineage(bundleA)),
    true,
    'lineage verification must succeed without full-buffer UTF-8 encoding',
  );

  const jsonFilesA = bundleA.files.filter((file) => file.kind === 'json');
  const jsonFilesB = bundleB.files.filter((file) => file.kind === 'json');
  assert.ok(jsonFilesA.length >= 5, 'expected java_block json files plus ashfox-lineage.json');
  assert.equal(jsonFilesA.length, jsonFilesB.length);

  const modelFile = jsonFilesA.find((file) => file.role === 'model');
  assert.ok(modelFile, 'expected java model JSON file');
  assert.ok(
    modelFile.text.length > 50_000,
    `expected large JSON export, got ${modelFile.text.length}`,
  );

  const lineageByPath = new Map(bundleA.lineage.files.map((entry) => [entry.path, entry]));
  for (let i = 0; i < jsonFilesA.length; i += 1) {
    const fileA = jsonFilesA[i]!;
    const fileB = jsonFilesB[i]!;
    assert.equal(Object.isFrozen(fileA), true);
    assert.equal('data' in fileA, false, `${fileA.path} must not retain duplicate data tree`);
    assert.equal(fileA.text, fileB.text, `${fileA.path} must be byte-identical across runs`);
    assert.equal(
      fileA.text,
      canonicalJsonString(JSON.parse(fileA.text)),
      `${fileA.path} text must be canonical JSON`,
    );
    const lineageEntry = lineageByPath.get(fileA.path);
    if (fileA.path !== 'ashfox-lineage.json') {
      assert.ok(lineageEntry, `missing lineage entry for ${fileA.path}`);
      const expected = nodeSha256(fileA.text);
      assert.equal(lineageEntry.sha256, expected.sha256, `${fileA.path} sha256 mismatch`);
      assert.equal(
        lineageEntry.byteLength,
        expected.byteLength,
        `${fileA.path} byteLength mismatch`,
      );
    }
  }
}

// 3. Bundle mutation isolation and lineage tamper rejection for JSON files.
{
  const project = exportProject();
  const adapted = adaptProjectForExport(
    project.document,
    readExportAdapterInput({ target: 'java_block', namespace: 'demo', modelPath: 'iso' }),
  );
  const mutableFile = {
    kind: 'json' as const,
    role: 'model' as const,
    path: 'assets/demo/models/iso.json',
    contentType: 'application/json' as const,
    text: '{"elements":[],"textures":{}}',
  };
  const bundle = createExportBundle(
    adapted,
    project.build,
    [],
    {
      target: { id: 'minecraft.java_block', version: '1.21' },
      rootPath: 'resource-pack',
      entrypoints: [mutableFile.path],
      files: [mutableFile],
    },
    analyzeProjectAnimationCapabilities(adapted, adapted.formatProfile.id),
  );

  mutableFile.text = '{"tampered":true}';
  assert.equal(
    verifyExportBundleLineage(bundle),
    true,
    'mutating input file must not affect bundle',
  );
  const stored = bundle.files.find((file) => file.path === mutableFile.path);
  assert.ok(stored && stored.kind === 'json');
  assert.equal(stored.text, '{"elements":[],"textures":{}}');

  const tamperedBundle = {
    ...bundle,
    files: bundle.files.map((file) =>
      file.path === mutableFile.path && file.kind === 'json'
        ? Object.freeze({ ...file, text: '{"tampered":true}' })
        : file,
    ),
  };
  assert.equal(
    verifyExportBundleLineage(tamperedBundle),
    false,
    'tampered JSON file text must fail lineage verification',
  );
}

// 4. Portable streaming parity & single-authority dispatch check before Node registration.
const portableBundleHash = withEncodeGuard(() => bundleHashOf(SAMPLE_RECEIPT));
const portableSnapshotHash = withEncodeGuard(() =>
  assetBuildDigest.digest(deliveryJson(SAMPLE_SNAPSHOT)),
);
{
  verifyDigestParity('portable');
  assert.equal(
    'registerFastHasher' in assetBuildDigest,
    false,
    'duplicate registry must be absent',
  );
  let [byteCalls, textCalls] = [0, 0];
  registerSha256ByteHasher(
    (bytes) => ((byteCalls += 1), createHash('sha256').update(bytes).digest('hex')),
    (text) => (
      (textCalls += 1),
      { hex: nodeSha256(text).sha256.slice(7), byteLength: Buffer.byteLength(text, 'utf8') }
    ),
  );
  assert.equal(
    assetBuildDigest.digest('single-authority'),
    nodeSha256('single-authority').sha256.slice(7),
  );
  assert.equal(
    assetBuildDigest.digest(new Uint8Array([1, 2, 3])),
    nodeSha256Bytes(new Uint8Array([1, 2, 3])).slice(7),
  );
  assert.deepEqual([textCalls, byteCalls], [1, 1], 'asset-build must dispatch through engine-core');
}

// 5. Registered Node delivery path: bounded OpenSSL Hash.update chunks, zero full-buffer encode, surrogate parity.
{
  require('../../../asset-build/src/node/nodeHash');

  const project = exportProject();
  const largeDoc = buildLargeJavaDocument(project.document, 180);
  const adapted = adaptProjectForExport(
    largeDoc,
    readExportAdapterInput({
      target: 'java_block',
      namespace: 'demo',
      modelPath: 'bulk_block_node',
    }),
  );

  const exportRun = withBoundedNodeHashGuard(4096, () =>
    exportMinecraftJavaBlock(adapted, project.build),
  );
  assert.ok(
    exportRun.updateCalls > 10,
    `expected multiple bounded OpenSSL Hash.update chunks, got ${exportRun.updateCalls}`,
  );
  assert.ok(
    exportRun.maxBytesSeen > 0 && exportRun.maxBytesSeen <= 4096,
    `expected bounded chunk size <= 4096, got ${exportRun.maxBytesSeen}`,
  );

  const verifyRun = withBoundedNodeHashGuard(4096, () =>
    verifyExportBundleLineage(exportRun.result),
  );
  assert.equal(verifyRun.result, true, 'Node path lineage verification must succeed');
  assert.ok(verifyRun.updateCalls > 10, 'Node path lineage verification must hash via OpenSSL');

  const lineageByPath = new Map(exportRun.result.lineage.files.map((entry) => [entry.path, entry]));
  for (const file of exportRun.result.files) {
    if (file.kind !== 'json' || file.path === 'ashfox-lineage.json') continue;
    const entry = lineageByPath.get(file.path);
    assert.ok(entry, `missing Node lineage entry for ${file.path}`);
    const expected = nodeSha256(file.text);
    assert.equal(entry.sha256, expected.sha256, `Node ${file.path} sha256 mismatch`);
    assert.equal(entry.byteLength, expected.byteLength, `Node ${file.path} byteLength mismatch`);
  }

  verifyDigestParity('node');
  assert.equal(
    bundleHashOf(SAMPLE_RECEIPT),
    portableBundleHash,
    'bundle receipt digest must be byte-stable between portable and Node modes',
  );
  assert.equal(
    assetBuildDigest.digest(deliveryJson(SAMPLE_SNAPSHOT)),
    portableSnapshotHash,
    'snapshot digest must be byte-stable between portable and Node modes',
  );
}

console.log('json bundle representation & streaming sha256 ok');
