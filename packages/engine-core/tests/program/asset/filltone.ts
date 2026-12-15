import assert from 'node:assert/strict';
import { compileFiles, diagnosticCodes, minRig } from '../../support/hygiene';

const source = `ashfox 1 model main {
${minRig}
resource S : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; }
surface Stone: S {
 material = opaque;
 texture atlas {
 background = base;
 background_alpha = 255;
 palette { base = (#444444, #666666, #888888); }
 chart c { layout = box; fill=base; pattern gradient { to=fill.base; axis=y; space=model; soft=0.35; } }
 }
}
component Body {
 requires rig skel: R;
 requires surface skin: S;
 bind bone root to skel.root;
 geometry { bone root { cube c { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.c; } } }
}
settings { density = 16; forward = north; profile = prop; }
skeleton = Skel;
use body : Body { skel = R; skin = Stone; }
}`;
for (const imported of [false, true]) {
  const binding = imported ? 'import "./lib.ashfox" as fill;' : 'design fill { base: unit = 4u; }';
  const main = source.replace('main {', 'main { ' + binding);
  const compile = (text: string) =>
    compileFiles('main.ashfox', [
      { path: 'main.ashfox', source: text },
      ...(imported
        ? [
            {
              path: 'lib.ashfox',
              source: 'ashfox 1 module lib { export design D { base: unit = 4u; } }',
            },
          ]
        : []),
    ]);
  const unused = compile(main);
  assert.ok(
    diagnosticCodes(unused).includes(imported ? 'asset.unused-import' : 'asset.unused-declaration'),
    unused.ok ? 'Expected an unused binding' : JSON.stringify(unused.diagnostics),
  );
  const used = compile(
    main.replace('size = (4u', 'size = (' + (imported ? 'fill.D.base' : 'fill.base')),
  );
  assert.ok(used.ok, used.ok ? '' : JSON.stringify(used.diagnostics));
}
