import assert from 'node:assert/strict';

import * as publicApi from '../../src';
import {
  EXPORT_PRESETS,
  EXPORT_TARGET_DEFINITIONS,
  type ExportFormatProfile,
  type ExportPreset,
  type ExportTargetDefinition,
  type ExportTargetId,
} from '../../src/model/exportFormat';
import {
  exportCompatibilityFor,
  exportTargetDescriptorForPreset,
} from '../../src/export/compatibility';
import { registeredExportCompatibilityEntries } from '../../src/export/compatibility/registry';
import { exportPresetForProfile } from '../../src/export/compatibility/target';
import type { ExportTargetId as ContractExportTargetId } from '../../src/export/contract';

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _presetExact: AssertExact<ExportPreset, ExportTargetDefinition['target']> = true;
const _targetIdExact: AssertExact<ExportTargetId, ContractExportTargetId> = true;
const _profileIdExact: AssertExact<ExportTargetId, ExportFormatProfile['id']> = true;
const _presetArrayExact: AssertExact<ExportPreset, (typeof EXPORT_PRESETS)[number]> = true;
assert.equal(_presetExact && _targetIdExact && _profileIdExact && _presetArrayExact, true);

assert.equal(
  'EXPORT_COMPATIBILITY_REGISTRY' in publicApi,
  false,
  'The mutable registry must not be part of the public API.',
);
assert.equal(
  'ASHFOX_GENERIC_FORMAT_VERSION' in publicApi,
  false,
  'The retired generic delivery branch must not remain public.',
);

const entries = registeredExportCompatibilityEntries();
assert.equal(
  entries,
  EXPORT_TARGET_DEFINITIONS,
  'The compatibility registry must project the single lower-layer target definition table.',
);
assert.deepEqual(
  EXPORT_PRESETS,
  entries.map((entry) => entry.target),
  'EXPORT_PRESETS must derive directly from the canonical target table.',
);
assert.equal(
  entries.length,
  4,
  'Each current target must have exactly one compatibility authority.',
);
assert.equal(Object.isFrozen(entries), true);
assert.ok(
  entries.every(
    (entry) =>
      Object.isFrozen(entry) && Object.isFrozen(entry.profile) && Object.isFrozen(entry.artifact),
  ),
);
assert.equal(
  Reflect.set(entries[0]!.profile, 'id', 'foreign'),
  false,
  'Nested compatibility profiles must be runtime immutable.',
);
assert.equal(
  Reflect.set(entries[0]!.artifact, 'rootPath', 'foreign'),
  false,
  'Nested artifact shape descriptors must be runtime immutable.',
);

const keys = entries.map((entry) => entry.target);
assert.equal(new Set(keys).size, keys.length, 'Every target key must have one current authority.');
const targetIds = entries.map((entry) => entry.profile.id);
assert.equal(
  new Set(targetIds).size,
  targetIds.length,
  'Every target ID must map to one unique preset.',
);
for (const entry of entries) {
  assert.equal(
    entries.filter((candidate) => candidate.target === entry.target).length,
    1,
    `${entry.target} must have exactly one current authority.`,
  );
  const descriptor = exportTargetDescriptorForPreset(entry.target);
  assert.equal(descriptor.preset, entry.target);
  assert.equal(descriptor.target.id, entry.profile.id);
  assert.equal(descriptor.artifact, entry.artifact);
  assert.equal(
    exportPresetForProfile({ id: entry.profile.id } as ExportFormatProfile),
    entry.target,
    `${entry.profile.id} must reverse-resolve to ${entry.target}.`,
  );
}

for (const invalid of [
  { id: 'minecraft.legacy' },
  { id: '' },
  { id: 'java_block' },
  null,
  undefined,
]) {
  assert.throws(
    () => exportPresetForProfile(invalid as unknown as ExportFormatProfile),
    /formatProfile\.id: Unknown export target id/u,
    'Invalid target IDs must fail closed instead of silently falling back to java_block.',
  );
}

assert.equal(exportCompatibilityFor('geckolib5')?.profile.minecraftVersion, '26.2');
assert.equal(
  Object.prototype.hasOwnProperty.call(exportCompatibilityFor('geckolib5')!.profile, 'version'),
  false,
  'The Gecko target ID owns the major family; no output-inert version label remains.',
);
assert.equal(exportCompatibilityFor('bedrock')?.profile.minecraftVersion, '26.45');
assert.equal(exportCompatibilityFor('java_block')?.profile.minecraftVersion, '26.2');
assert.equal(exportCompatibilityFor('glb')?.profile.version, '2.0');
assert.throws(
  () => Reflect.apply(exportCompatibilityFor, null, ['bedrock', '26.30']),
  /exactly one target/u,
  'A retired second selector argument must fail instead of being ignored.',
);

console.log('export compatibility single authority ok');
