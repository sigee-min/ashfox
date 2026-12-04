import assert from 'node:assert/strict';
import { scanStdLibrary, type StdModule } from './scan';

// Gate: one std definition per exported component or contract name, so `library std search`
// never offers two same-named, mutually incompatible definitions (for example two rifles
// whose surfaces and sockets cannot be shared).
const UNIQUE_KINDS = new Set([
  'component',
  'rig contract',
  'socket contract',
  'surface contract',
  'seq',
]);

// Closed list of explicitly aliased duplicates: rig-scoped socket contracts that each rig
// family declares for its own attachment frames. Anything else must have one owner.
const ALIASED = new Set([
  'socket contract CapeMount: std/model/rig/biped, std/model/rig/chibi',
  'socket contract HandGrip: std/model/rig/biped, std/model/rig/chibi',
  'socket contract HeadHelmSocket: std/model/armor/helm, std/model/rig/chibi',
]);

const duplicateNames = (modules: ReadonlyMap<string, StdModule>): string[] => {
  const owners = new Map<string, string[]>();
  for (const module of modules.values()) {
    for (const decl of module.exports) {
      if (!UNIQUE_KINDS.has(decl.kind)) continue;
      const key = `${decl.kind} ${decl.name}`;
      owners.set(key, [...(owners.get(key) ?? []), module.spec]);
    }
  }
  return [...owners]
    .filter(([, specs]) => specs.length > 1)
    .map(([key, specs]) => `${key}: ${specs.join(', ')}`)
    .filter((line) => !ALIASED.has(line))
    .sort();
};

const modules = scanStdLibrary();
assert.deepEqual(duplicateNames(modules), [], 'Duplicate std export names');

// The firearm family has exactly one owner, compatible with the attachment sockets.
const rifleOwners = [...modules.values()]
  .filter((m) => m.exports.some((e) => e.kind === 'component' && e.name === 'AssaultRifle'))
  .map((m) => m.spec);
assert.deepEqual(rifleOwners, ['std/model/weapon/firearm_kit']);

// Regression: the lint itself reports a duplicated contract.
const twin = (spec: string): StdModule => ({
  spec,
  logicalPath: `library/${spec}.ashfox`,
  source: '',
  imports: new Map(),
  exports: [{ spec, kind: 'surface contract', name: 'RifleSurface', body: [] }],
});
assert.deepEqual(
  duplicateNames(
    new Map([
      ['std/a/b/c', twin('std/a/b/c')],
      ['std/a/b/d', twin('std/a/b/d')],
    ]),
  ),
  ['surface contract RifleSurface: std/a/b/c, std/a/b/d'],
);

console.log('std export names: unique');
