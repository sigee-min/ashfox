import assert from 'node:assert/strict';

import { readExportAdapterInput, ExportAdapterInputError } from '../../src/project/exportInput';
import {
  exportCompatibilityFor,
  exportTargetDescriptorForPreset,
} from '../../src/export/compatibility';
import {
  assertExportBundleMatchesPreset,
  exportPresetForBundle,
  exportPresetForProfile,
} from '../../src/export/compatibility/target';
import { registeredExportCompatibilityEntries } from '../../src/export/compatibility/registry';
import type { ExportBundle, JsonExportFile } from '../../src/export/contract';
import { createCompactJsonPrimaryExportFile } from '../../src/export/json';
import type { ExportFormatProfile } from '../../src/model/exportFormat';
import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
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
  VALID_ASSET_SOURCE.replace('origin = (-2u, 0u, -2u)', 'origin = (-1u, 0u, -2u)'),
  'adapter-alternate',
);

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
    /workspace, entry, and build identity/u,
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
    /workspace, entry, and build identity/u,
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
    /workspace, entry, and document/u,
    'A swapped derived document must not authorize export.',
  );
  console.log('export adapter current-only hardcut ok');
})();

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
