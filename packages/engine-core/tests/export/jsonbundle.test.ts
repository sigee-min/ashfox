import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { canonicalJsonString } from '../../src/canonicalJson';
import { adaptProjectForExport } from '../../src/export/adapter';
import { createCompactJsonExportFile } from '../../src/export/json';
import { createExportBundle, verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
import type { AxisCubeNode, ProjectDocument } from '../../src/model';
import { readExportAdapterInput } from '../../src/project/exportInput';
import { sha256Utf8Summary } from '../../src/provenance/digest';
import { exportProject } from './fixture';

const nodeSha256 = (text: string): { sha256: string; byteLength: number } => ({
  sha256: `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
  byteLength: Buffer.byteLength(text, 'utf8'),
});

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
  const bundle = createExportBundle(adapted, project.build, [], {
    target: { id: 'minecraft.java_block', version: '1.21' },
    rootPath: 'resource-pack',
    entrypoints: [mutableFile.path],
    files: [mutableFile],
  });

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

// 4. Streaming sha256Utf8Summary boundary parity (empty, chunk boundaries, surrogate pairs, lone surrogates).
{
  const boundarySamples = [
    '',
    'a'.repeat(63),
    'a'.repeat(64),
    'a'.repeat(1024),
    'a'.repeat(1023) + '\u{1F680}' + 'b'.repeat(100), // 4-byte surrogate pair spanning 1024-char chunk boundary
    'a'.repeat(1023) + '\uD800' + 'x', // lone high surrogate at chunk boundary
    'a'.repeat(1024) + '\uDC00' + 'y', // lone low surrogate right after chunk boundary
    '용'.repeat(1500) + '\u{1F98A}'.repeat(300), // multi-chunk multi-byte UTF-8
  ];
  for (const sample of boundarySamples) {
    const actual = withEncodeGuard(() => sha256Utf8Summary(sample));
    const expected = nodeSha256(sample);
    assert.deepEqual(actual, expected, `sha256Utf8Summary mismatch for len=${sample.length}`);
  }
}

console.log('json bundle representation & streaming sha256 ok');
