import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  compileSoundRecipe,
  prepareSoundRecipe,
  soundRecipeBudget,
  SoundError,
} from '@ashfox/audio-core';
import { compileDirectoryWorkspace } from '../../src';
import { prepareDirectorySound } from '../../src/compiler/directory/sound';

const sound = (id: string, index = 0) => ({
  path: `assets/sounds/${id}.ashfox`,
  source: `ashfox 1
sound ${id} {
  profile = ui; duration = 100ms; seed = 7;
  voice flutter : noise {
    color = pink;
    gain { env = ad; attack = 0ms; peak = ${0.4 + index * 0.001}; }
  }
  seq main {
    step first { voice = flutter; at = 0s; duration = ${30 + index}ms; }
  }
  master { peak = -2db; }
}`,
});

const compile = (count: number) => {
  const entries = Array.from({ length: count }, (_, i) => {
    const name = `lunar_whirr_${i}`;
    return { name, path: `sounds/${name}.ashfox` };
  });
  return compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'lunar',
      packages: [
        {
          name: 'tones',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            dependencies: [],
            entries,
            modules: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    entries.map(({ name }, i) => sound(name, i)),
  );
};

const plan: typeof import('../../../audio-core/src/plan') = require('../../../audio-core/src/plan');
const render: typeof import('../../../audio-core/src/render') = require('../../../audio-core/src/render');
const validate = mock.fn(plan.validatePlan);
const synthesize = mock.fn(render.renderValidatedRecipe);
const validation = mock.getter(plan, 'validatePlan', () => validate);
const rendering = mock.getter(render, 'renderValidatedRecipe', () => synthesize);
try {
  const accepted = compile(2);
  assert.ok(accepted.ok, accepted.ok ? undefined : JSON.stringify(accepted.diagnostics));
  assert.equal(validate.mock.callCount(), 2);
  assert.equal(synthesize.mock.callCount(), 4);
  for (const call of synthesize.mock.calls) {
    const recipe = call.arguments[0];
    assert.ok(validate.mock.calls.some(({ arguments: [input] }) => input === recipe));
  }
  validate.mock.resetCalls();
  synthesize.mock.resetCalls();
  const denied = compile(65);
  assert.ok(!denied.ok);
  assert.equal(denied.diagnostics[0]?.code, 'sound.budget');
  assert.match(denied.diagnostics[0]!.message, /sources=65\/64/);
  assert.equal(validate.mock.callCount(), 65);
  assert.equal(synthesize.mock.callCount(), 0);
} finally {
  rendering.mock.restore();
  validation.mock.restore();
}

const file = sound('quartz_whisper');
const { resolvedRecipe } = prepareDirectorySound(new Map([[file.path, file]]), file.path);
const raw = structuredClone(resolvedRecipe);
const expected = compileSoundRecipe(raw, file.path);
const prepared = prepareSoundRecipe(raw);
assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.budget));
assert.deepEqual(prepared.budget, soundRecipeBudget(raw));
Object.assign(raw.output as object, { gainDb: 200 });
assert.deepEqual(prepared.compile(file.path), expected);
for (const read of [compileSoundRecipe, soundRecipeBudget, prepareSoundRecipe]) {
  assert.throws(() => read(raw), /recipe.output.gainDb/);
}

const loud = { ...resolvedRecipe, output: { gainDb: 24, peakDb: -12 } };
const clipped = prepareSoundRecipe(loud);
const diagnostic = (run: () => unknown) => {
  try {
    run();
    assert.fail('expected a master ceiling failure');
  } catch (error) {
    assert.ok(error instanceof SoundError);
    return [error.path, error.detail, error.hint];
  }
};
const failure = diagnostic(() => compileSoundRecipe(loud, file.path));
assert.ok(failure[1]?.includes(file.path));
loud.output.gainDb = -24;
assert.deepEqual(
  diagnostic(() => clipped.compile(file.path)),
  failure,
);
