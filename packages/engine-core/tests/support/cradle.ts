import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from './camera';
import { loadStdLibsCached } from './stdlibs';

// A hollow support with a pennant above its rails. Only the solid frame should collide.
const source = `ashfox 1
model cradle {
 rig contract R { joint root { parent = none; role = root; channels = rotation; } }
 skeleton S implements R { bind root { parent_origin = (0u,0u,0u); } }
 surface contract Skin {
  chart floor box { coverage = opaque; }
  chart rail box { coverage = opaque; }
  chart flag flat { coverage = opaque; }
  material = opaque;
 }
 surface paint: Skin {
  material = opaque;
  texture enamel {
   density = 2; background = wood; background_alpha = 255;
   palette { wood = ramp(#682e1a,warm); signal = ramp(#68cddd,cool); }
   chart floor box { fill = wood; }
   chart rail box { fill = signal; }
   chart flag flat { fill = signal; }
  }
 }
 component Frame {
  requires rig r: R; requires surface s: Skin;
  bind bone base to r.root;
  geometry { bone base {
   cube board { origin = (-7u,0u,-5u); size = (14u,2u,10u); surface = s.floor; }
   cube left { origin = (-7u,2u,-5u); size = (2u,10u,10u); mirror_x = right; surface = s.rail; }
   plane banner { origin = (-6u,12u,0u); size = (6u,6u); u_axis = (1u,0u,0u); v_axis = (0u,1u,0u); surface = s.flag; }
  } }
 }
 settings { density = 16; forward = north; profile = prop; }
 skeleton = S;
 use Frame as frame { r = R; s = paint; }
}`;
export const compileCradle = () => {
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'fixture',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'cradle', path: 'cradle.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'build' },
    exports: [],
  });
  const out = compileDirectoryWorkspace(
    cfg,
    [{ path: 'assets/models/cradle.ashfox', source }],
    loadStdLibsCached(),
  );
  assert.ok(out.ok, out.ok ? '' : JSON.stringify(out.diagnostics));
  const model = out.products[0];
  assert.ok(model?.kind === 'model');
  return model;
};
