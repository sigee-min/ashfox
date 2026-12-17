import type { AuthoredAssetWorkspace } from '../../../src/project/workspace';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { compileDirectoryWorkspace } from '../../support/camera';

export const IDENTITY_FRAME =
  'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';

export const MINIMAL_RIG_SKELETON = `  resource R : rig_contract {
    handedness = right;
    ${IDENTITY_FRAME}
    joint root {
      parent = none; role = root;
      ${IDENTITY_FRAME}
      channels = rotation; mirror = none;
    }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); ${IDENTITY_FRAME} }
  }`;

export const workspaceJson = (opts: {
  readonly name?: string;
  readonly pkgName?: string;
  readonly root?: string;
  readonly entries: readonly { readonly name: string; readonly path: string }[];
  readonly modules?: readonly { readonly subpath: string; readonly path: string }[];
  readonly include?: readonly string[];
}): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: opts.name ?? 'demo',
    packages: [
      {
        name: opts.pkgName ?? opts.name ?? 'demo',
        root: opts.root ?? 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: opts.entries,
          modules: opts.modules ?? [],
        },
      },
    ],
    include: opts.include ?? ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

export const demoWorkspaceConfig = (
  entryName = 'main',
  path = 'main.ashfox',
  name = 'demo',
): string =>
  workspaceJson({
    name,
    pkgName: 'demo',
    root: 'assets/models',
    entries: [{ name: entryName, path }],
  });

export const compileDemoModel = (source: string) =>
  compileDirectoryWorkspace(demoWorkspaceConfig(), [{ path: 'assets/models/main.ashfox', source }]);

export const minimalModel = (opts: {
  readonly contractCharts: string;
  readonly textureBody: string;
  readonly geometry: string;
  readonly surfaceName?: string;
  readonly textureName?: string;
  readonly settings?: string;
  readonly material?: string;
}): string => {
  const surfaceName = opts.surfaceName ?? 'coat';
  const textureName = opts.textureName ?? 'tex';
  const material = opts.material ?? 'opaque';
  const settings = opts.settings ?? 'density = 16; forward = north;';
  return `ashfox 1
model main {
${MINIMAL_RIG_SKELETON}
  resource Skin : surface_contract {
    ${opts.contractCharts}
    material = ${material};
  }
  surface ${surfaceName}: Skin {
    material = ${material};
    texture ${textureName} {
      ${opts.textureBody}
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        ${opts.geometry}
      }
    }
  }
  settings { ${settings} }
  skeleton = S;
  use body : Body { skeleton = R; skin = ${surfaceName}; }
}`;
};

export const VALID_ASSET_SOURCE = `ashfox 1
model wolf {
  export resource CreatureRig : rig_contract {
    handedness = right;
    ${IDENTITY_FRAME}
    joint root {
      parent = none;
      role = root;
      ${IDENTITY_FRAME}
      channels = (rotation, scale);
      mirror = none;
    }
  }
  export skeleton Wolf : CreatureRig {
    bind root { parent_origin = (0u, 0u, 0u); ${IDENTITY_FRAME} }
  }
  export resource Fur : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface red_fur: Fur {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px);
      background = shadow;
      background_alpha = 255;
      palette { shadow = #4a170f; body = (#4a170f, #a83a1f, #e06b32); }
      chart body { layout = box; at = (0px, 0px); fill = body; }
      grain clustered { seed = 23; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: CreatureRig;
    requires surface skin: Fur;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso {
          at = (-2u, 0u, -2u);
          size = (4u, 4u, 4u);
          surface = skin.body;
        }
      }
    }
  }
  settings { density = 16; forward = north; }
    skeleton = Wolf;
    use body : Body { skeleton = CreatureRig; skin = red_fur; }
}`;

export const validAssetWorkspace = (source = VALID_ASSET_SOURCE): AuthoredAssetWorkspace =>
  workspaceFixture([{ path: 'wolf/main.ashfox', source }], {
    root: 'wolf',
    packageName: 'wolf',
    entries: [{ name: 'wolf', path: 'main.ashfox' }],
  });
