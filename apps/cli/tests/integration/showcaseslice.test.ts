import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { entrySourceProductKeys, materializeShowcaseSlice } from './support/showcaseslice';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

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
model bunting {
  import "std/model/prop/village" as prop;
  import "prop_modules/street_skins" as street;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = prop.VillagePropSkeleton;
  use prop.Bunting(span = arg_span) as part { skeleton = prop.VillagePropRig; skin = finish; }
  variant long { arg_span = 140u; part = bunting; finish = street.bunting_fair; }
  variant short { arg_span = 76u; part = bunting; finish = street.bunting_fair; }
}`;

const inlineVariantModel = `ashfox 1
model bunting {
  import "std/model/prop/village" as prop;
  import "prop_modules/street_skins" as street;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = prop.VillagePropSkeleton;
  /* variant commented_out { arg_span = 10u; part = bunting; finish = street.bunting_fair; } */
  use prop.Bunting(span = arg_span) as part { skeleton = prop.VillagePropRig; skin = finish; } variant long { arg_span = 140u; part = bunting; finish = street.bunting_fair; } variant short { arg_span = 76u; part = bunting; finish = street.bunting_fair; }
}`;

const expectedBuntingKeys = ['models/bunting_long', 'models/bunting_short'];
assert.deepEqual(
  entrySourceProductKeys('models', 'bunting', multilineVariantModel, 'props/bunting.ashfox'),
  expectedBuntingKeys,
  'multiline variant declarations resolve via canonical elaboration',
);
assert.deepEqual(
  entrySourceProductKeys('models', 'bunting', inlineVariantModel, 'props/bunting.ashfox'),
  expectedBuntingKeys,
  'same-line variant declarations and block comments resolve identically to multiline formatting',
);

const realBuntingSource = fs.readFileSync(
  path.join(REPO_ROOT, 'showcase/assets/models/props/bunting.ashfox'),
  'utf8',
);
assert.deepEqual(
  entrySourceProductKeys('models', 'bunting', realBuntingSource, 'props/bunting.ashfox'),
  expectedBuntingKeys,
);

const tempDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-slice-variants-'));
try {
  const cfgPath = materializeShowcaseSlice(
    path.join(tempDir, 'showcase'),
    ['models/bunting'],
    true,
  );
  const sliced = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { name: string; entry: { packageName: string; entryName: string } }[];
  };
  assert.deepEqual(
    sliced.exports.map((e) => e.name).sort(),
    ['bunting_long', 'bunting_short'],
    'materialized showcase slice retains variant exports and excludes unrelated exports',
  );
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
console.log('showcaseslice canonical variant product key resolution ok');
