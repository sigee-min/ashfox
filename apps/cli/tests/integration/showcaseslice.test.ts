import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSlicesPartitionShowcase,
  showcaseCheckSlices,
  roundRobinPart,
  entrySourceProductKeys,
  materializeShowcaseSlice,
} from './support/showcaseslice';

const ordinaryModel = `ashfox 1
model crate {
  /* variant fake_block { arg = 1u; } */
  // variant fake_line { arg = 2u; }
  settings { density = 16; forward = north; profile = prop; }
}`;

assert.deepEqual(
  entrySourceProductKeys('models', 'crate', ordinaryModel, 'props/crate.ashfox'),
  ['models/crate'],
  'ordinary model ignores variant-looking text in line and block comments',
);

const multilineVariantModel = `ashfox 1
model pennant {
  import "std/model/rig/rigid" as rigid;
  import "std/model/prop/village" as prop;
  import "./finish.ashfox" as street;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = rigid.RigidRoot;
  use part : prop.Bunting { span = arg_span; skeleton = rigid.RigidRig; skin = finish; }
  variant long { arg_span = 140u; part = pennant; finish = street.fabric; }
  variant short { arg_span = 76u; part = pennant; finish = street.fabric; }
}`;

const inlineVariantModel = `ashfox 1
model pennant {
  import "std/model/rig/rigid" as rigid;
  import "std/model/prop/village" as prop;
  import "./finish.ashfox" as street;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = rigid.RigidRoot;
  /* variant commented_out { arg_span = 10u; part = pennant; finish = street.fabric; } */
  use part : prop.Bunting { span = arg_span; skeleton = rigid.RigidRig; skin = finish; } variant long { arg_span = 140u; part = pennant; finish = street.fabric; } variant short { arg_span = 76u; part = pennant; finish = street.fabric; }
}`;

const expectedPennantKeys = ['models/pennant_long', 'models/pennant_short'];
assert.deepEqual(
  entrySourceProductKeys('models', 'pennant', multilineVariantModel, 'props/pennant.ashfox'),
  expectedPennantKeys,
  'multiline variant declarations resolve via canonical elaboration',
);
assert.deepEqual(
  entrySourceProductKeys('models', 'pennant', inlineVariantModel, 'props/pennant.ashfox'),
  expectedPennantKeys,
  'same-line variant declarations and block comments resolve identically to multiline formatting',
);

const slices = showcaseCheckSlices();
assertSlicesPartitionShowcase(slices);
for (const count of [2, 3, 5]) {
  const parts = Array.from({ length: count }, (_, i) => roundRobinPart(slices, i + 1, count));
  assert.deepEqual(
    parts
      .flat()
      .map((s) => s.id)
      .sort(),
    slices.map((s) => s.id).sort(),
  );
}
assert.throws(() => assertSlicesPartitionShowcase(slices.slice(1)), /cover/u);
assert.throws(() => assertSlicesPartitionShowcase([...slices, slices[0]!]), /overlap/u);

const tempDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-slice-variants-'));
try {
  const root = path.join(tempDir, 'fixture');
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets', 'pennant.ashfox'), multilineVariantModel);
  fs.writeFileSync(path.join(root, 'assets', 'finish.ashfox'), 'ashfox 1 module finish {}');
  const manifest = {
    entries: [{ name: 'pennant', path: 'pennant.ashfox' }],
    modules: [{ subpath: './finish', path: 'finish.ashfox' }],
  };
  fs.writeFileSync(
    path.join(root, '.ashfoxworkspace'),
    JSON.stringify({
      libraries: [{ name: 'std' }],
      packages: [{ name: 'models', root: 'assets', manifest }],
      exports: ['pennant_long', 'pennant_short', 'unrelated'].map((name) => ({
        name,
        entry: { packageName: 'models', entryName: name },
      })),
      packs: [],
    }),
  );
  const cfgPath = materializeShowcaseSlice(
    path.join(tempDir, 'showcase'),
    ['models/pennant'],
    true,
    undefined,
    root,
  );
  const sliced = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { name: string; entry: { packageName: string; entryName: string } }[];
  };
  assert.deepEqual(
    sliced.exports.map((e) => e.name).sort(),
    ['pennant_long', 'pennant_short'],
    'materialized showcase slice retains variant exports and excludes unrelated exports',
  );
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
console.log('showcaseslice canonical variant product key resolution ok');
