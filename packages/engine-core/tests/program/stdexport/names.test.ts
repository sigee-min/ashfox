import assert from 'node:assert/strict';
import { describeVirtualModule } from '../../../src';
import { scanStdLibrary, type StdModule } from './scan';

// Gate: one std definition per exported component or contract name, so `library std search`
// never offers two same-named, mutually incompatible definitions (for example two rifles
// whose surfaces and sockets cannot be shared).
const UNIQUE_KINDS = new Set([
  'component',
  'rig_contract',
  'socket_contract',
  'surface_contract',
  'seq',
]);

// Closed list of explicitly aliased duplicates: rig-scoped socket_contracts that each rig
// family declares for its own attachment frames. Anything else must have one owner.
const ALIASED = new Set([
  'socket_contract CapeMount: std/model/rig/biped, std/model/rig/chibi',
  'socket_contract HandGrip: std/model/rig/biped, std/model/rig/chibi',
  'socket_contract HeadHelmSocket: std/model/armor/helm, std/model/rig/chibi',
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

for (const [module, pose, motion] of [
  ['shooter/stance', 'lowered', 'low_ready'],
  ['shooter/stance', 'shouldered', 'shoulder'],
  ['twohand_melee', 'ready', 'twohand_idle'],
] as const) {
  const spec = `std/model/motion/humanoid/${module}`;
  const { exports } = describeVirtualModule(spec, modules.get(spec)!.source);
  const rig = 'biped.BipedRig';
  assert.equal(exports.find((e) => e.kind === 'pose' && e.name === pose)?.target, rig, pose);
  assert.equal(exports.find((e) => e.kind === 'motion' && e.name === motion)?.target, rig, motion);
}
assert.deepEqual(
  describeVirtualModule(
    'std/model/motion/local',
    'ashfox 1\nmodule local { pose hidden : R {} export pose shown : R {} }',
  ).exports,
  [{ kind: 'pose', name: 'shown', target: 'R' }],
);

// The staff family has exactly one owner, defining MageStaffSurface.
const staffOwners = [...modules.values()]
  .filter((m) =>
    m.exports.some((e) => e.kind === 'surface_contract' && e.name === 'MageStaffSurface'),
  )
  .map((m) => m.spec);
assert.deepEqual(staffOwners, ['std/model/weapon/staff']);

// Regression: the lint itself reports a duplicated contract.
const twin = (spec: string): StdModule => ({
  spec,
  logicalPath: `library/${spec}.ashfox`,
  source: '',
  imports: new Map(),
  exports: [{ spec, kind: 'surface_contract', name: 'RifleSurface', body: [] }],
});
assert.deepEqual(
  duplicateNames(
    new Map([
      ['std/a/b/c', twin('std/a/b/c')],
      ['std/a/b/d', twin('std/a/b/d')],
    ]),
  ),
  ['surface_contract RifleSurface: std/a/b/c, std/a/b/d'],
);

// Regression: obsolete QuickLids pixel stamps are deleted and masked humanoid actions stay upper-body.
const faceExports = new Set(modules.get('std/model/face/expressions')!.exports.map((e) => e.name));
assert.ok(!['lid_row', 'lid_half', 'lid_contact'].some((id) => faceExports.has(id)));
const lowerWrite =
  /\b(root|pelvis|left_leg|left_shin|left_foot|right_leg|right_shin|right_foot)\.(position|rotation|scale)\b/u;
const upperMods =
  'onehand_melee,twohand_melee,shield,bow,crossbow,staff,gesture,horde,infected'.split(',');
assert.deepEqual(
  upperMods.filter((m) => lowerWrite.test(modules.get(`std/model/motion/humanoid/${m}`)!.source)),
  [],
);

console.log('std export names: unique');
