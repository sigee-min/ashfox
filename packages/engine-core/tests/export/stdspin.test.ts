import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  compileDirectoryWorkspace,
  openAssetProject,
  readExportAdapterInput,
  virtualLibrarySpecifierFromPath,
} from '../../src';
import { compileProjectBundle } from '../../src/export/pipeline/compile';

// #R2-5/#R2-10 golden: the std spin motions keep monotonic full turns on Minecraft targets.
const repoRoot = path.resolve(__dirname, '../../../..');
const loadStd = (dir: string, rel = '', out = new Map<string, string>()): Map<string, string> => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) loadStd(full, next, out);
    else if (entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};
const virtualLibs = loadStd(path.join(repoRoot, 'library/std'));

const modelSource = (name: string, rig: string, motion: string, root: string): string =>
  `ashfox 1
model ${name} {
  import "std/model/rig/${rig.split('.')[0]}" as r;
  import "std/model/motion/${motion.split('.')[0]}" as m;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = r.${rig.split('.')[1]}Skeleton;
  motions = [m.${motion.split('.')[1]}];
  surface contract S { chart b box { coverage = opaque; } material = opaque; }
  surface skin: S { material = opaque; texture atlas { density = 2; background = void; background_alpha = 255; palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); } chart b box { fill = tone; } } }
  component C { requires rig s: r.${rig.split('.')[1]}Rig; requires surface u: S; bind bone ${root} to s.${root}; geometry { bone ${root} { cube c { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = u.b; } } } }
  use C as main { s = r.${rig.split('.')[1]}Rig; u = skin; }
}`;

const openModel = (name: string, source: string) => {
  const compiled = compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'stdspin',
      packages: [
        {
          name: 'app',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name, path: `models/${name}.ashfox` }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [{ path: `assets/models/${name}.ashfox`, source }],
    virtualLibs,
  );
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product = compiled.ok ? compiled.products[0] : undefined;
  assert.ok(product?.kind === 'model');
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: { id: name, revision: 'rev1', createdAt: '2000-01-01T00:00:00.000Z' },
  });
  assert.ok(opened.ok, opened.ok ? '' : JSON.stringify(opened.diagnostics));
  return opened.project;
};

type McEnvelope = { readonly vector?: readonly number[]; readonly post?: readonly number[] };
type McKey = readonly number[] | McEnvelope;
const axisValues = (channel: unknown, axis: number): readonly number[] => {
  assert.ok(channel && typeof channel === 'object' && !Array.isArray(channel));
  return Object.entries(channel as Record<string, McKey>)
    .sort((left, right) => Number(left[0]) - Number(right[0]))
    .map(([, key]) => {
      const envelope = key as McEnvelope;
      const vector = Array.isArray(key) ? key : (envelope.post ?? envelope.vector);
      assert.ok(vector, 'numeric key vector');
      return vector[axis]!;
    });
};

const assertSpin = (
  label: string,
  values: readonly number[],
  turns: number,
  others: readonly (readonly number[])[],
) => {
  const direction = Math.sign(values[values.length - 1]! - values[0]!);
  assert.notEqual(direction, 0, `${label} must turn`);
  values.slice(1).forEach((value, index) => {
    assert.ok(
      (value - values[index]!) * direction > 0,
      `${label} rotating axis must change monotonically (${values[index]} -> ${value})`,
    );
  });
  assert.ok(
    Math.abs(Math.abs(values[values.length - 1]! - values[0]!) - 360 * turns) < 1e-3,
    `${label} keeps ${turns} full turn(s): ${values.join(', ')}`,
  );
  for (const other of others) {
    assert.ok(
      other.every((value) => Math.abs(value) < 1e-3),
      `${label} stays single-axis`,
    );
  }
};

const cases = [
  {
    name: 'stdveh',
    source: modelSource('stdveh', 'vehicle.Vehicle', 'vehicle.drive_spin', 'root'),
    bones: ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr'],
    axis: 0,
    turns: 1,
  },
  {
    name: 'stddrone',
    source: modelSource('stddrone', 'drone.Drone', 'mech.drone_hover', 'body'),
    bones: ['rotor_1', 'rotor_2', 'rotor_3', 'rotor_4'],
    axis: 1,
    turns: 2,
  },
];

for (const entry of cases) {
  const project = openModel(entry.name, entry.source);
  for (const target of ['bedrock', 'geckolib5'] as const) {
    const bundle = compileProjectBundle(
      project,
      readExportAdapterInput({ target, namespace: 'ashfox', modelPath: `entity/${entry.name}` }),
    );
    const file = bundle.files.find((item) => item.kind === 'json' && /animation/u.test(item.path));
    assert.ok(file?.kind === 'json', `${entry.name} ${target} animation JSON`);
    const animations = (
      file.data as { animations: Record<string, { bones: Record<string, { rotation?: unknown }> }> }
    ).animations;
    const [animation] = Object.values(animations);
    assert.ok(animation);
    for (const bone of entry.bones) {
      const rotation = animation.bones[bone]?.rotation;
      assertSpin(
        `${entry.name} ${target} ${bone}`,
        axisValues(rotation, entry.axis),
        entry.turns,
        [0, 1, 2].filter((axis) => axis !== entry.axis).map((axis) => axisValues(rotation, axis)),
      );
    }
  }
}
