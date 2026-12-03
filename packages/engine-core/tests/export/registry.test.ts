import assert from 'node:assert/strict';

import * as publicApi from '../../src';
import { exportCompatibilityFor, exportCompatibilityOptions } from '../../src/export/compatibility';
import { registeredExportCompatibilityEntries } from '../../src/export/compatibility/registry';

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
  entries.length,
  5,
  'Each current target must have exactly one compatibility authority.',
);
assert.equal(Object.isFrozen(entries), true);
assert.ok(entries.every((entry) => Object.isFrozen(entry) && Object.isFrozen(entry.profile)));
assert.equal(
  Reflect.set(entries[0]!.profile, 'id', 'foreign'),
  false,
  'Nested compatibility profiles must be runtime immutable.',
);

const keys = entries.map((entry) => entry.target);
assert.equal(new Set(keys).size, keys.length, 'Every target key must have one current authority.');
for (const target of new Set(entries.map((entry) => entry.target))) {
  assert.equal(
    entries.filter((entry) => entry.target === target).length,
    1,
    `${target} must have exactly one current authority.`,
  );
  assert.equal(exportCompatibilityOptions(target).length, 1);
  assert.equal(
    'isDefaultVersion' in exportCompatibilityOptions(target)[0]!,
    false,
    'A current-only registry must not expose a default selector.',
  );
  assert.equal('gameVersion' in exportCompatibilityOptions(target)[0]!, false);
  assert.equal('gameVersionLabel' in exportCompatibilityOptions(target)[0]!, false);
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
