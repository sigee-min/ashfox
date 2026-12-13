import * as expr from '../../src/audit/model/exprAudit';
import * as eye from '../../src/audit/model/eyeAudit';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { eyeFailure, createEyeFindings } from '../../src/audit/model/eyeEvidence';
import type { CompiledModel } from '../../src/model/compiled';
import type { CubeNode } from '../../src/model/scene';
import { compileDirectoryWorkspace } from './camera';

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'eyes',
  packages: [
    {
      name: 'eyes',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
export const compile = (source: string) =>
  compileDirectoryWorkspace(config, [{ path: 'assets/models/main.ashfox', source }]);
export const source = `ashfox 1
model main {
  rig contract R { joint a { parent = none; role = root; channels = rotation; } }
  skeleton S implements R { bind a { parent_origin = (0u,0u,0u); } }
  surface contract Skin {
    material = opaque;
    chart stone box { coverage = opaque; }
    chart bead box { coverage = opaque; }
  }
  surface coat: Skin {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #151921; pale = ramp(#cebc98, warm); dark = ramp(#233140, cool); }
      stamp marks {
        size = (8px,4px);
        rect ring { x = 0px; y = 0px; width = 3px; height = 4px; mirror = x; fill = dark; }
        rect core { x = 1px; y = 1px; width = 1px; height = 2px; mirror = x; fill = pale; }
      }
      chart stone box { fill = pale; face north { stamp marks { at = (2px,4px); face_role = eye; protect = true; } } }
      chart bead box { fill = dark; }
    }
  }
  component C {
    requires rig sk: R;
    requires surface paint: Skin;
    bind bone a to sk.a;
    geometry { bone a {
      cube alpha { origin = (-3u,0u,-3u); size = (6u,6u,6u); surface = paint.stone; }
      cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u); mirror_x = gamma; surface = paint.bead; }
    } }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use C as c { sk = R; paint = coat; }
}`;
export const visor = (mask: string) =>
  source
    .replaceAll('material = opaque;', 'material = cutout;')
    .replace('background_alpha = 255', 'background_alpha = 0')
    .replace(
      'chart bead box { coverage',
      'chart shield flat { coverage = binary; } chart bead box { coverage',
    )
    .replace(
      'chart bead box { fill',
      `chart shield flat { mask { ${mask} } fill = dark; } chart bead box { fill`,
    )
    .replace(
      'cube alpha',
      `plane visor { origin = (3u,0u,-5u); size = (6u,6u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); surface = paint.shield; }
  cube alpha`,
    );
export const expressionSource = (x: number, mirror: string) =>
  source
    .replace('role = root', 'role = head')
    .replaceAll('material = opaque;', 'material = cutout;')
    .replace('background_alpha = 255', 'background_alpha = 0')
    .replace('size = (8px,4px)', 'size = (12px,4px)')
    .replace(/face north { stamp marks .*} }/, '}')
    .replace('chart bead box { coverage = opaque;', 'chart eyes flat { coverage = binary;')
    .replace(
      'chart bead box { fill = dark; }',
      `chart eyes flat {
        mask { rect iris { x = ${x}px; y = 2px; width = 2px; height = 2px; ${mirror} } }
        fill = dark; stamp marks { at = (0px,4px); }
      }`,
    )
    .replace(
      /cube beta .*}/,
      `expression_slot eyes {
        origin = (3u,0u,-3u); size = (6u,6u);
        u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = paint.eyes;
      }`,
    );

export const animated = (model: CompiledModel): CompiledModel => {
  const root = Object.values(model.scene.nodes).find((n) => n.kind === 'bone')!;
  const nodes = {
    ...model.scene.nodes,
    b: { ...root, id: 'b', parentId: root.id },
    c: { ...root, id: 'c', parentId: 'b' },
  };
  return {
    ...model,
    profile: undefined,
    scene: { ...model.scene, nodes },
    animations: {
      idle: {
        id: 'idle',
        name: 'idle',
        durationSeconds: 1,
        fps: 24,
        loop: 'loop',
        channels: {},
        triggers: {},
      },
    },
  };
};

export const countDetectors = (run: () => void) => {
  const calls = [0, 0, 0, 0];
  const restore: Array<() => void> = [];
  function track<T extends object, K extends keyof T>(obj: T, key: K, i: number) {
    const original = obj[key];
    if (typeof original !== 'function') throw new Error(String(key));
    Object.assign(obj, {
      [key]: (...args: never[]) => {
        calls[i] = calls[i]! + 1;
        return original(...args);
      },
    });
    restore.push(() => Object.assign(obj, { [key]: original }));
  }
  try {
    track(expr, 'findOverhangingExpressionDetails', 0);
    track(expr, 'findOccludedExpressionDetails', 1);
    track(expr, 'findPinprickEyeSlots', 2);
    track(eye, 'findNeonEyeSlots', 3);
    run();
    return calls;
  } finally {
    for (const reset of restore) reset();
  }
};

export const rayCounts = (model: CompiledModel, head: CubeNode, remote: number) => {
  const geometry = analyzeSceneGeometry(model.scene, model.textures);
  const source = geometry.obbs.find((o) => o.nodeId === head.id)!;
  let count = 0;
  const blockers = Array.from({ length: remote || 1 }, (_, i) => {
    const dx = remote ? 100 + i * 10 : 0;
    const center = [dx, 3, -10] as const;
    return {
      ...source,
      nodeId: String(i),
      opaque: true,
      eyeSurface: undefined,
      corners: source.corners.map(([x, y, z]) => [x + dx, y, z - 10] as const),
      get center() {
        count++;
        return center;
      },
    };
  });
  const scene = { ...geometry, obbs: [source, ...blockers] };
  eyeFailure(model, { scene, profile: 'creature', findings: createEyeFindings(model, scene) });
  return count;
};
