'use strict';

import assert from 'node:assert/strict';

import { emptyHooksDocument, type ExportBundle, type HooksDocument } from '../../src';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { registerTest } from '../support/pending';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { canonicalJsonString } from '../../src/canonicalJson';
import { adaptProjectForExport } from '../../src/export/adapter';
import { readExportAdapterInput, ExportAdapterInputError } from '../../src/project/exportInput';
import {
  exportCompatibilityFor,
  exportTargetDescriptorForPreset,
} from '../../src/export/compatibility';
import {
  assertExportBundleMatchesPreset,
  exportPresetForBundle,
  exportPresetForProfile,
} from '../../src/export/compatibility';
import { registeredExportCompatibilityEntries } from '../../src/export/compatibility';
import type { JsonExportFile } from '../../src/export/contract';
import { createCompactJsonPrimaryExportFile } from '../../src/export/json';
import type { ExportFormatProfile } from '../../src/model/exportFormat';
import { createExportBundle } from '../../src/export/pipeline/bundle';
import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
import { createTextureCopy } from '../../src/export/minecraft';
import { canonicalTextureBytes } from '../../src/export/texture';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportProject } from './fixture';

const minecraft = {
  target: 'bedrock',
  namespace: 'ashfox',
  modelPath: 'entity/bog',
} as const;
const glb = { target: 'glb', modelPath: 'models/bog' } as const;
assert.deepEqual(readExportAdapterInput(minecraft), minecraft);
assert.deepEqual(readExportAdapterInput(glb), glb);
assert.equal(Object.isFrozen(readExportAdapterInput(minecraft)), true);

const rejects = (value: unknown, path: string): void =>
  assert.throws(
    () => readExportAdapterInput(value),
    (error: unknown) => error instanceof ExportAdapterInputError && error.path === path,
  );
rejects({ ...minecraft, gameVersion: '26.45' }, 'exportAdapter.gameVersion');
rejects({ target: 'bedrock', modelPath: 'bog' }, 'exportAdapter.namespace');
rejects({ target: 'glb', namespace: 'ashfox', modelPath: 'bog' }, 'exportAdapter.namespace');
rejects({ ...minecraft, modelPath: ' bog ' }, 'exportAdapter.modelPath');
rejects({ ...minecraft, namespace: ' Ashfox ' }, 'exportAdapter.namespace');
rejects(Object.assign(Object.create({}), minecraft), 'exportAdapter');

const nonEnumerable = { ...minecraft } as Record<string, unknown>;
Object.defineProperty(nonEnumerable, 'gameVersion', {
  enumerable: false,
  value: '26.45',
});
rejects(nonEnumerable, 'exportAdapter.gameVersion');
const symbolic = { ...minecraft, [Symbol('gameVersion')]: '26.45' };
rejects(symbolic, 'exportAdapter');
const accessor = { namespace: 'ashfox', modelPath: 'bog' } as Record<string, unknown>;
Object.defineProperty(accessor, 'target', {
  enumerable: true,
  get: () => 'bedrock',
});
rejects(accessor, 'exportAdapter.target');

assert.throws(() => Reflect.apply(readExportAdapterInput, null, []), /exactly one input/u);
assert.throws(
  () => Reflect.apply(exportCompatibilityFor, null, ['bedrock', '26.45']),
  /exactly one target/u,
);

assert.deepEqual(exportTargetDescriptorForPreset('bedrock').target, {
  id: 'minecraft.bedrock',
  version: '26.45',
});
assert.deepEqual(exportTargetDescriptorForPreset('geckolib5').target, {
  id: 'minecraft.java.geckolib5',
  version: '26.2',
});
assert.deepEqual(exportTargetDescriptorForPreset('java_block').target, {
  id: 'minecraft.java_block',
  version: '26.2',
});
assert.deepEqual(exportTargetDescriptorForPreset('glb').target, {
  id: 'gltf.2',
  version: '2.0',
});
assert.equal(
  exportTargetDescriptorForPreset('bedrock'),
  exportTargetDescriptorForPreset('bedrock'),
  'Each target must resolve to one sealed descriptor object.',
);
assert.equal(Object.isFrozen(exportTargetDescriptorForPreset('bedrock').target), true);

// A primary JSON serializer must reject incompatible descriptor kinds at compile time.
type JsonPrimaryArtifact = Parameters<typeof createCompactJsonPrimaryExportFile>[0];
const _jsonKindSealed: JsonPrimaryArtifact['primaryKind'] extends JsonExportFile['kind']
  ? true
  : never = true;
const _jsonMimeSealed: JsonPrimaryArtifact['primaryContentType'] extends JsonExportFile['contentType']
  ? true
  : never = true;
assert.equal(_jsonKindSealed && _jsonMimeSealed, true);

// A valid nondefault MIME type must come from the descriptor, not the sidecar default.
const alternatePrimary = createCompactJsonPrimaryExportFile(
  {
    ...exportTargetDescriptorForPreset('java_block').artifact,
    primaryContentType: 'model/gltf+json',
  },
  'model.json',
  { z: 1, a: 2 },
);
assert.deepEqual(alternatePrimary, {
  kind: 'json',
  role: 'model',
  path: 'model.json',
  contentType: 'model/gltf+json',
  text: '{"a":2,"z":1}',
});
assert.equal(Object.isFrozen(alternatePrimary), true);

const glbBundle = (): ExportBundle =>
  ({
    target: { id: 'gltf.2', version: '2.0' },
    rootPath: 'gltf',
    files: [
      {
        kind: 'binary',
        role: 'model',
        path: 'bog.glb',
        contentType: 'model/gltf-binary',
      },
    ],
  }) as unknown as ExportBundle;
assert.equal(exportPresetForBundle(glbBundle()), 'glb');
assert.doesNotThrow(() => assertExportBundleMatchesPreset('glb', glbBundle()));
const old = glbBundle();
(old.target as { version: string }).version = '1.0';
assert.equal(exportPresetForBundle(old), null);
assert.throws(() => assertExportBundleMatchesPreset('glb', old), /target\.version/u);

const bedrockBundle = ({
  files = [
    {
      kind: 'json',
      role: 'geometry',
      path: 'models/entity/bog.geo.json',
      contentType: 'application/json',
    },
  ],
}: { files?: readonly unknown[] } = {}): ExportBundle =>
  ({
    target: { id: 'minecraft.bedrock', version: '26.45' },
    rootPath: 'bedrock-resource-pack-assets',
    files,
  }) as unknown as ExportBundle;
assert.equal(exportPresetForBundle(bedrockBundle()), 'bedrock');
assert.throws(
  () => assertExportBundleMatchesPreset('bedrock', bedrockBundle({ files: [] })),
  /exportBundle\.files/u,
);
assert.throws(
  () =>
    assertExportBundleMatchesPreset(
      'bedrock',
      bedrockBundle({ files: [...bedrockBundle().files, ...bedrockBundle().files] }),
    ),
  /exportBundle\.files/u,
  'A duplicated primary role must not self-identify as a delivery preset.',
);
assert.throws(
  () =>
    assertExportBundleMatchesPreset(
      'bedrock',
      bedrockBundle({
        files: [
          {
            kind: 'json',
            role: 'geometry',
            path: 'models/entity/bog.geo.json',
            contentType: 'model/gltf+json',
          },
        ],
      }),
    ),
  /exportBundle\.files\[0\]/u,
);

const empty = exportProject(undefined, 'adapter-hardcut');
const alternate = exportProject(
  VALID_ASSET_SOURCE.replace('at = (-2u, 0u, -2u)', 'at = (-1u, 0u, -2u)'),
  'adapter-alternate',
);

const assertRejectedWrites = (writes: readonly (() => unknown)[]): void => {
  for (const write of writes) assert.throws(write, TypeError);
};

const assertFrozenHeader = (bundle: ExportBundle): void => {
  assertRejectedWrites([
    // @ts-expect-error The published schema version is readonly.
    () => (bundle.schemaVersion = bundle.schemaVersion),
    // @ts-expect-error The published project identity is readonly.
    () => (bundle.projectId = bundle.projectId),
    // @ts-expect-error The published revision is readonly.
    () => (bundle.revision = bundle.revision),
    // @ts-expect-error The published target is readonly.
    () => (bundle.target = bundle.target),
    // @ts-expect-error The target identity is readonly.
    () => (bundle.target.id = bundle.target.id),
    // @ts-expect-error The target version is readonly.
    () => (bundle.target.version = bundle.target.version),
    // @ts-expect-error The root path is readonly.
    () => (bundle.rootPath = 'other'),
    // @ts-expect-error The entrypoint array reference is readonly.
    () => (bundle.entrypoints = []),
    // @ts-expect-error The entrypoint elements are readonly.
    () => (bundle.entrypoints[0] = 'other.json'),
    // @ts-expect-error The files array reference is readonly.
    () => (bundle.files = []),
    // @ts-expect-error File array elements are readonly.
    () => (bundle.files[0] = bundle.files[0]!),
    // @ts-expect-error The lineage reference is readonly.
    () => (bundle.lineage = bundle.lineage),
    // @ts-expect-error The findings array reference is readonly.
    () => (bundle.findings = []),
    // @ts-expect-error The adaptation receipt is readonly.
    () => (bundle.adaptations = bundle.adaptations),
  ]);
};

const assertFrozenFiles = (bundle: ExportBundle): void => {
  const binary = bundle.files.find((file) => file.kind === 'binary');
  const json = bundle.files.find((file) => file.kind === 'json');
  const blob = bundle.files.find((file) => file.kind === 'blob-copy');
  assert.ok(binary && json && blob);
  assert.ok([binary, json, blob, blob.source].every(Object.isFrozen));
  assertRejectedWrites([
    // @ts-expect-error Binary record kind is readonly.
    () => (binary.kind = 'binary'),
    // @ts-expect-error Binary record role is readonly.
    () => (binary.role = 'model'),
    // @ts-expect-error Binary record path is readonly.
    () => (binary.path = 'other.bin'),
    // @ts-expect-error Binary record MIME type is readonly.
    () => (binary.contentType = 'image/png'),
    // @ts-expect-error The byte-array reference is readonly, not the bytes.
    () => (binary.data = new Uint8Array()),
    // @ts-expect-error JSON record kind is readonly.
    () => (json.kind = 'json'),
    // @ts-expect-error JSON record role is readonly.
    () => (json.role = 'manifest'),
    // @ts-expect-error JSON record path is readonly.
    () => (json.path = 'other.json'),
    // @ts-expect-error JSON record MIME type is readonly.
    () => (json.contentType = 'model/gltf+json'),
    // @ts-expect-error JSON record text is readonly.
    () => (json.text = '{}'),
    // @ts-expect-error Blob record kind is readonly.
    () => (blob.kind = 'blob-copy'),
    // @ts-expect-error Blob record role is readonly.
    () => (blob.role = 'texture'),
    // @ts-expect-error Blob record path is readonly.
    () => (blob.path = 'other.png'),
    // @ts-expect-error Blob record MIME type is readonly.
    () => (blob.contentType = 'image/jpeg'),
    // @ts-expect-error Blob record source reference is readonly.
    () => (blob.source = blob.source),
    // @ts-expect-error The nested source record is readonly.
    () => (blob.source.bucket = 'other'),
    // @ts-expect-error The nested source record is readonly.
    () => (blob.source.key = 'other'),
    // @ts-expect-error The nested source record is readonly.
    () => (blob.source.contentType = 'image/jpeg'),
    // @ts-expect-error The nested source record is readonly.
    () => (blob.source.contentHash = 'other'),
    // @ts-expect-error The nested source record is readonly.
    () => (blob.source.byteLength = 1),
  ]);
};

const assertFrozenReceipts = (bundle: ExportBundle): void => {
  const finding = bundle.findings[0];
  const adaptation = bundle.adaptations.converted[0];
  assert.ok(finding && adaptation);
  assert.ok(Object.isFrozen(finding) && Object.isFrozen(adaptation));
  assertRejectedWrites([
    // @ts-expect-error Finding elements are readonly.
    () => (bundle.findings[0] = finding),
    // @ts-expect-error The published finding record is readonly.
    () => (finding.message = 'other'),
    // @ts-expect-error The omission array reference is readonly.
    () => (bundle.adaptations.omitted = []),
    // @ts-expect-error The conversion array reference is readonly.
    () => (bundle.adaptations.converted = []),
    // @ts-expect-error Omission array elements are readonly, even when empty.
    () => (bundle.adaptations.omitted[0] = adaptation),
    // @ts-expect-error Conversion array elements are readonly.
    () => (bundle.adaptations.converted[0] = adaptation),
    // @ts-expect-error Adaptation code is readonly.
    () => (adaptation.code = 'other'),
    // @ts-expect-error Adaptation path is readonly.
    () => (adaptation.path = 'other'),
    // @ts-expect-error Adaptation message is readonly.
    () => (adaptation.message = 'other'),
    // @ts-expect-error Optional adaptation identifiers are readonly.
    () => (adaptation.clipId = 'other'),
    // @ts-expect-error Optional adaptation identifiers are readonly.
    () => (adaptation.channelId = 'other'),
    // @ts-expect-error Optional adaptation identifiers are readonly.
    () => (adaptation.triggerId = 'other'),
    // @ts-expect-error Optional adaptation identifiers are readonly.
    () => (adaptation.keyframeId = 'other'),
  ]);
};

{
  const document = adaptProjectForExport(empty.document, {
    target: 'java_block',
    namespace: 'ashfox',
    modelPath: 'adapter_hardcut',
  });
  const texture = Object.values(document.textures)[0]!;
  const copy = createTextureCopy(document, { ...texture, raster: undefined });
  assert.equal(copy.kind, 'blob-copy');
  const { textureBinding: _binding, ...blob } = copy;
  const data = new Uint8Array([1, 2, 3]);
  const files = [
    {
      kind: 'binary',
      role: 'buffer',
      path: 'model.bin',
      contentType: 'application/octet-stream',
      data,
    },
    {
      kind: 'json',
      role: 'model',
      path: 'model.json',
      contentType: 'application/json',
      text: '{}',
    },
    blob,
  ] satisfies readonly ExportBundle['files'][number][];
  const bundle = createExportBundle(
    document,
    empty.build,
    [
      {
        code: 'format.render_mode_dropped',
        severity: 'warning',
        path: 'scene',
        message: 'fixture',
      },
    ],
    {
      target: { ...exportTargetDescriptorForPreset('java_block').target },
      rootPath: 'fixture',
      entrypoints: ['model.json'],
      files: files.map((file) => (file.kind === 'blob-copy' ? copy : file)),
    },
    analyzeProjectAnimationCapabilities(document, document.formatProfile.id),
  );
  const manifest = bundle.files.find((file) => file.path === 'ashfox-lineage.json');
  assert.ok(manifest && manifest.kind === 'json');
  const text = manifest.text;
  assertFrozenHeader(bundle);
  assertFrozenFiles(bundle);
  assertFrozenReceipts(bundle);
  assert.deepEqual(bundle.files.slice(0, -1), files);
  assert.equal(canonicalJsonString(bundle.lineage), text);

  const binary = bundle.files.find((file) => file.kind === 'binary');
  assert.ok(binary);
  binary.data[0] = 4;
  assert.equal(data[0], 1);
}

const pending = (async () => {
  const textures = new Map(
    Object.values(empty.document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(empty.document, t), contentType: t.source.contentType },
    ]),
  );
  const resolveBlob = async (blob: { key: string }) => textures.get(blob.key) ?? null;
  const emitted = await compileProjectBundleResolved(
    empty,
    { target: 'glb', modelPath: 'adapter_hardcut' },
    { resolveBlob },
  );
  assert.equal(exportPresetForBundle(emitted), 'glb');
  assert.equal(
    emitted.target,
    exportTargetDescriptorForPreset('glb').target,
    'The exporter must consume the sole registry target descriptor.',
  );
  assert.equal(Object.isFrozen(emitted), true);
  assert.equal(Object.isFrozen(emitted.entrypoints), true);
  assert.equal(Object.isFrozen(emitted.files), true);
  assert.equal(Object.isFrozen(emitted.lineage), true);
  assert.equal(Object.isFrozen(emitted.findings), true);
  assert.equal(Object.isFrozen(emitted.adaptations), true);

  const before = canonicalJsonString(empty.document);
  const deliveries = [];
  for (const entry of registeredExportCompatibilityEntries()) {
    const adapter =
      entry.target === 'glb'
        ? { target: 'glb' as const, modelPath: 'adapter_hardcut' }
        : {
            target: entry.target,
            namespace: 'ashfox',
            modelPath: 'adapter_hardcut',
          };
    const bundle = await compileProjectBundleResolved(empty, adapter, { resolveBlob });
    deliveries.push({ entry, adapter, bundle });
  }
  for (const { entry, adapter, bundle } of deliveries.reverse()) {
    const repeat = await compileProjectBundleResolved(empty, adapter, { resolveBlob });
    assert.equal(canonicalJsonString(empty.document), before);
    assert.deepEqual(repeat, bundle);
    for (const [index, file] of bundle.files.entries()) {
      if (file.kind !== 'binary') continue;
      const other = repeat.files[index]!;
      assert.ok(other.kind === 'binary');
      assert.notEqual(file.data.buffer, other.data.buffer);
    }
    const descriptor = exportTargetDescriptorForPreset(entry.target);
    assert.equal(exportPresetForBundle(bundle), entry.target);
    assert.equal(bundle.target, descriptor.target);
    assert.equal(bundle.rootPath, entry.artifact.rootPath);
    const primaryFiles = bundle.files.filter((file) => file.role === entry.artifact.primaryRole);
    assert.equal(primaryFiles.length, 1);
    assert.equal(primaryFiles[0]!.kind, entry.artifact.primaryKind);
    assert.equal(primaryFiles[0]!.contentType, entry.artifact.primaryContentType);
    assert.equal(primaryFiles[0]!.path.endsWith(entry.artifact.primarySuffix), true);
    assert.doesNotThrow(() => assertExportBundleMatchesPreset(entry.target, bundle));
  }

  assert.throws(
    () => exportPresetForProfile({ id: 'minecraft.unknown' } as unknown as ExportFormatProfile),
    /formatProfile\.id: Unknown export target id/u,
  );
  const forgedTargetBundle = {
    ...emitted,
    target: { id: 'minecraft.unknown', version: '26.2' },
  } as unknown as ExportBundle;
  assert.equal(exportPresetForBundle(forgedTargetBundle), null);
  assert.throws(
    () => assertExportBundleMatchesPreset('java_block', forgedTargetBundle),
    /exportBundle\.target\.id/u,
  );

  assert.throws(
    () => assertExportBundleMatchesPreset('bedrock', emitted),
    /Requested bedrock but emitted glb/u,
  );

  await assert.rejects(
    () =>
      compileProjectBundleResolved(
        {
          ...empty,
          build: { ...empty.build, productHash: alternate.build.productHash },
        },
        glb,
        { resolveBlob },
      ),
    /requires an opened project/u,
    'A forged build identity must not authorize export.',
  );
  await assert.rejects(
    () =>
      compileProjectBundleResolved(
        {
          ...empty,
          workspace: alternate.workspace,
        },
        glb,
        { resolveBlob },
      ),
    /requires an opened project/u,
    'A swapped workspace must not authorize export.',
  );
  await assert.rejects(
    () =>
      compileProjectBundleResolved(
        {
          ...empty,
          document: alternate.document,
        },
        glb,
        { resolveBlob },
      ),
    /requires an opened project/u,
    'A swapped derived document must not authorize export.',
  );
  console.log('export adapter current-only hardcut ok');
})();

// Hooks no-op returns input document untouched; emission triggers detach scene graph cleanly.
const testHooksNoopAndEmit = (): void => {
  type AppendOptions = Parameters<typeof appendHooksToGltfDocument>[2];
  const makeTracked = (boneNames: readonly string[], nodeCount: number) => {
    const reads = { nodeCopies: 0, childLists: 0 };
    const nodes = Array.from({ length: nodeCount }, (_, index): GltfNode => {
      const name = boneNames[index - 1] ?? `bone_${index}`;
      const children = [index * 2 + 1, index * 2 + 2].filter((c) => c < nodeCount);
      Object.freeze(children);
      const node: GltfNode = {
        name,
        ...(children.length > 0 ? { children } : {}),
        extras: Object.freeze({ ashfoxId: name, ashfoxKind: 'bone' as const }),
      };
      return new Proxy(Object.freeze(node), {
        ownKeys: (target) => {
          reads.nodeCopies += 1;
          return Reflect.ownKeys(target);
        },
        get: (target, key, receiver) => {
          if (key === 'children') reads.childLists += 1;
          return Reflect.get(target, key, receiver);
        },
      });
    });
    const rootNodes = [0];
    const scenes = [Object.freeze({ nodes: rootNodes })];
    Object.freeze(rootNodes);
    Object.freeze(scenes);
    Object.freeze(nodes);
    const document: GltfDocument = Object.freeze({
      asset: { version: '2.0' as const, generator: 'test' },
      scene: 0 as const,
      scenes,
      nodes,
    });
    return { document, reads };
  };
  const partialHumanoid = ['right_hand', 'left_hand', 'chest'] as const;
  const noopCases: readonly {
    label: string;
    bones?: readonly string[];
    hooks?: HooksDocument;
    options?: Partial<AppendOptions>;
  }[] = [
    { label: 'absent hooks' },
    { label: 'empty hooks', hooks: emptyHooksDocument('crate') },
    { label: 'empty rig sockets', options: { rigSockets: [] } },
    { label: 'empty rig contract', options: { rigContract: '' } },
    { label: 'incomplete humanoid', bones: partialHumanoid },
    { label: 'humanoid without rigSockets', bones: [...partialHumanoid, 'head'] },
  ];
  for (const { label, bones = [], hooks, options } of noopCases) {
    for (const nodeCount of [0, 20_000]) {
      const { document, reads } = makeTracked(bones, nodeCount);
      assert.equal(
        appendHooksToGltfDocument(document, hooks, { unitScale: 1 / 16, ...options }),
        document,
        label,
      );
      assert.deepEqual(reads, { nodeCopies: 0, childLists: 0 }, label);
    }
  }
  const anchor: HooksDocument['anchors'][number] = {
    id: 'grip',
    schema: 'std.slot',
    bone: 'bone_1',
    position: [0, 4, 0],
    normal: [0, 1, 0],
    rotation: [0, 0, 0],
    space: '3d',
    parent: { kind: 'bone', id: 'bone_1' },
    props: {},
  };
  const socket = {
    id: 'crest',
    contract: 'ArmorSlot',
    jointId: 'bone_2',
    origin: [0, 4, 0],
    xAxis: [1, 0, 0],
    upAxis: [0, 1, 0],
    zAxis: [0, 0, 1],
  } as const;
  for (const { label, hooks, options, appended } of [
    {
      label: 'hook anchor',
      hooks: { ...emptyHooksDocument('crate'), anchors: [anchor] },
      appended: { name: 'anchor_grip', parent: 'bone_1' },
    },
    {
      label: 'rig socket',
      options: { rigSockets: [socket] },
      appended: { name: 'anchor_crest', parent: 'bone_2' },
    },
    { label: 'rig contract', options: { rigContract: 'BossMultiRig' } },
  ]) {
    const { document } = makeTracked([], 9);
    const before = JSON.stringify(document);
    const result = appendHooksToGltfDocument(document, hooks, { unitScale: 1 / 16, ...options });
    assert.notEqual(result, document, label);
    assert.ok(result.extras?.ashfox, label);
    assert.equal(JSON.stringify(document), before, label);
    document.nodes.forEach((node, index) => {
      assert.notEqual(result.nodes[index], node, label);
      if (node.children) assert.notEqual(result.nodes[index]?.children, node.children, label);
    });
    assert.notEqual(result.scenes[0]?.nodes, document.scenes[0]?.nodes, label);
    if (!appended) continue;
    const childIndex = result.nodes.findIndex((n) => n.name === appended.name);
    assert.ok(childIndex >= document.nodes.length, label);
    assert.ok(
      result.nodes.find((n) => n.name === appended.parent)?.children?.includes(childIndex),
      label,
    );
  }
};
testHooksNoopAndEmit();
registerTest(pending);
