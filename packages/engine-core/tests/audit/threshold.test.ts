import assert from 'node:assert/strict';
import { DEFAULT_AUDIT_THRESHOLD } from '@ashfox/internal-contracts';
import {
  compileSpriteDocument,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  parseSpriteSource,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const compileSprite = (contrast: number, cx = 32, rx = 22) => {
  const source = `ashfox 1
sprite threshold_item {
  export resource paint : material { ramp { mode = auto; base = #7e99b5; preset = gem; } }
  profile = item;
  canvas = (64px, 64px);
  ellipse body {
    at = (${cx}px, 32px); rx = ${rx}px; ry = ${rx}px;
    material = paint;
    shade { form = round; light = top_left; contrast = ${contrast}; }
  }
  outline edge { mode = sel_out; strength = 1; inner_rim = true; }
}`;
  const parsed = parseSpriteSource(source, 'threshold.ashfox');
  assert.ok(parsed.item);
  const compiled = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    'threshold.ashfox',
  );
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const sprite = compiled.products[0];
  assert.ok(sprite);
  return sprite;
};

const modelSource = (y: number, detailed: boolean): string => `ashfox 1
model threshold_block {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface stone: Skin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px);
      density = 1;
      background = base;
      background_alpha = 255;
      palette {
        base = (#51565e, #7c828a, #aeb5bf);
        trim = (#3f444c, #5f6670, #c2c8d1);
        ${detailed ? 'moss = (#3a592b, #5b8242, #87b563);' : ''}
      }
      ${detailed ? 'stamp crest { size = (4px, 3px); rect moss { at = (1px, 0px); size = (2px, 3px); fill = moss; } dot moss_2 { at = (0px, 1px); mirror = x; fill = moss; } }' : ''}
      chart body { layout = box;
        fill = base;
        grain = clustered;
        pattern border { paint = trim; width = 1px; edges = ${detailed ? 'all' : 'top'}; }
        pattern ao { strength = 0.25; radius = 0.5u; }
        ${detailed ? 'face north { stamp crest { at = (5px, 6px); protect = true; } }' : ''}
      }
      grain clustered { seed = 101; }
      ${detailed ? 'tone painterly;' : ''}
    }
  }
  component Body {
    requires rig skel: R;
    requires surface skin: Skin;
    bind bone root to skel.root;
    geometry {
      bone root {
        cube body { at = (-8u, ${y}u, -8u); size = (16u, 16u, 16u); surface = skin.body; }
      }
    }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = S;
  use body : Body { skel = R; skin = stone; }
}`;

const compileModel = (y: number, detailed = false, waiver = '') => {
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'audit-threshold',
    packages: [
      {
        name: 'audit-threshold',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'threshold_block', path: 'main.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const compiled = compileDirectoryWorkspace(config, [
    {
      path: 'assets/models/main.ashfox',
      source: modelSource(y, detailed).replace(
        'model threshold_block {',
        'model threshold_block {' + waiver,
      ),
    },
  ]);
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const product = compiled.products[0];
  assert.ok(product?.kind === 'model');
  return { model: product.model, telemetry: product.telemetry };
};

type EvaluateAudit = (
  threshold?: number,
) => ReturnType<typeof evaluateSpriteQuality> | ReturnType<typeof evaluateAssetQuality>;

const assertThresholds = (evaluate: EvaluateAudit, defaultPass: boolean): void => {
  const baseline = evaluate();
  const { score, hardGates } = baseline;
  // Both fixtures must exercise the pass/needs_work band, not the hard fail or excellent band.
  assert.ok(
    score >= 50 && score < 85,
    `fixture score ${score} escaped the intermediate grade band`,
  );
  assert.ok(
    hardGates.every((gate) => gate.passed),
    JSON.stringify(hardGates),
  );
  assert.equal(score >= DEFAULT_AUDIT_THRESHOLD, defaultPass);
  assert.equal(baseline.threshold, DEFAULT_AUDIT_THRESHOLD);
  assert.equal(baseline.passed, defaultPass);
  assert.equal(baseline.grade, defaultPass ? 'pass' : 'needs_work');
  assert.deepEqual(evaluate(DEFAULT_AUDIT_THRESHOLD), baseline);

  // In particular, a gate-passing score below 75 is a pass at an explicit inclusive threshold.
  for (const [threshold, passed, grade] of [
    [score - 1, true, 'pass'],
    [score, true, 'pass'],
    [score + 1, false, 'needs_work'],
  ] as const) {
    const report = evaluate(threshold);
    assert.equal(report.threshold, threshold);
    assert.equal(report.score, score);
    assert.deepEqual(report.hardGates, hardGates);
    assert.equal(report.passed, passed);
    assert.equal(report.grade, grade, `score ${score}, threshold ${threshold}`);
  }
};

const assertFailedHardGate = (evaluate: EvaluateAudit, gateId: string): void => {
  const report = evaluate(50);
  assert.equal(report.threshold, 50);
  assert.ok(report.score >= report.threshold, 'fixture must meet the explicit threshold');
  assert.ok(report.hardGates.some((gate) => gate.id === gateId && !gate.passed));
  assert.equal(report.passed, false);
  assert.equal(report.grade, 'fail');
};

const simpleSprite = compileSprite(0);
const shadedSprite = compileSprite(2, 13, 14);
for (const [sprite, defaultPass] of [
  [simpleSprite, false],
  [shadedSprite, true],
] as const) {
  assertThresholds((threshold) => evaluateSpriteQuality(sprite, { threshold }), defaultPass);
}
const overflowingSprite = {
  ...simpleSprite,
  telemetry: { ...simpleSprite.telemetry, clipOverflowCount: 1 },
};
assertFailedHardGate(
  (threshold) => evaluateSpriteQuality(overflowingSprite, { threshold }),
  'clip_containment',
);

const simpleModel = compileModel(0);
const detailedModel = compileModel(0, true);
for (const [input, defaultPass] of [
  [simpleModel, false],
  [detailedModel, true],
] as const) {
  assertThresholds((threshold) => evaluateAssetQuality(input, { threshold }), defaultPass);
}
const ungroundedModel = compileModel(2);
assertFailedHardGate(
  (threshold) => evaluateAssetQuality(ungroundedModel, { threshold }),
  'ground_contact',
);
const reason = 'Suspended display';
const declaration = 'waive ground_contact = "Suspended display";';
const waived = compileModel(2, false, declaration);
const measured = evaluateAssetQuality(ungroundedModel);
const withReason = evaluateAssetQuality(waived, { threshold: 0 });
assert.equal(withReason.score, measured.score);
assert.deepEqual(
  withReason.hardGates,
  measured.hardGates.map((g) => (g.id === 'ground_contact' ? { ...g, waivedReason: reason } : g)),
);
assert.ok(withReason.passed);
for (const bad of [
  declaration.repeat(2),
  declaration.replace(reason, '  '),
  declaration.replace('ground_contact', 'unknown'),
]) {
  assert.throws(() => compileModel(2, false, bad), /asset.invalid-waiver/);
}
console.log('sprite and model audit threshold boundaries ok');
