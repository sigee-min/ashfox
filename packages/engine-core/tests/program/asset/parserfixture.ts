import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import type { AssetHirResult } from '../../../src/compiler/program/asset/contract';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { sourceSpan } from '../../../src/project/source/lexer';
import { type AuthoredAssetWorkspace } from '../../../src/project/workspace';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';

export const frame = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
// A concrete endpoint may choose a different local origin and basis while
// retaining the socket contract's declared handedness.
export const localSocketFrame =
  'frame { at = (2u, 0u, 0u); x_axis = (0, 1, 0); y_axis = (-1, 0, 0); z_axis = (0, 0, 1); }';

export const rig = `ashfox 1
module rig {
  export resource WingMount : socket_contract {
    handedness = right;
    ${frame}
  }
  export resource DragonRig : rig_contract {
    handedness = right;
    ${frame}
    joint root { parent = none; role = root; ${frame} channels = (rotation, scale); mirror = none; }
    joint chest { parent = root; role = chest; ${frame} channels = rotation; mirror = none; }
    socket wing: WingMount { joint = chest; capacity = many; ${frame} }
  }
  export skeleton Adult : DragonRig {
    bind root { parent_origin = (0u, 0u, 0u); ${frame} }
    bind chest { parent_origin = (0u, 20u, 0u); ${frame} }
  }
  export motion idle : DragonRig {
    duration = 1s;
    fps = 24;
    loop = loop;
    rest_relative = true;
    track chest.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 1s = (10deg, 0deg, 0deg) step;
    }
  }
}`;

export const surface = `ashfox 1
module surface {
  export resource Skin : surface_contract {
    chart body { layout = box; size = (16px, 16px); coverage = opaque; }
    material = cutout;
  }
  export surface scales: Skin {
    material = cutout;
    texture atlas {
      chart body { layout = box; at = (0px, 0px); }
    }
  }
}`;

export const body = `ashfox 1
module body {
  import "./rig.ashfox" as r;
  import "./surface.ashfox" as s;
  export component Body {
    param length: unit;
    requires rig skeleton: r.DragonRig;
    requires surface skin: s.Skin;
    provides socket child: r.WingMount capacity = many;
    bind bone root to skeleton.root;
    bind socket child to bone root { ${frame} }
    geometry {
      bone root {
        cube body {
          at = (0u, 0u, 0u);
          size = (12u, 12u, 12u);
          surface = skin.body;
        }
        bone private {
          cube detail { at = (1u, 1u, 1u); size = (2u, 2u, 2u); surface = skin.body; }
        }
      }
    }
  }
}`;

export const mount = `ashfox 1
module mount {
  import "./rig.ashfox" as r;
  import "./surface.ashfox" as s;
  export component Mount {
    requires surface skin: s.Skin;
    requires socket wing: r.WingMount;
    bind socket wing to bone anchor { ${localSocketFrame} }
    geometry {
      bone anchor {
        cube plate { at = (0u, 0u, 0u); size = (4u, 4u, 4u); surface = skin.body; }
      }
    }
  }
}`;

export const root = `ashfox 1
model boss {
  import "./rig.ashfox" as r;
  import "./surface.ashfox" as s;
  import "./body.ashfox" as b;
  import "./mount.ashfox" as m;
  settings { density = 16; forward = north; }
  skeleton = r.Adult;
  motions = [r.idle];
  use body : b.Body {
    length = 4u;
    skeleton = r.DragonRig;
    skin = s.scales;
  }
  use mount : m.Mount {
    skin = s.scales;
  }
  connect skeleton.wing -> mount.wing;
}`;

export const moduleDefinitions = [
  { subpath: './rig', path: 'rig.ashfox' },
  { subpath: './surface', path: 'surface.ashfox' },
  { subpath: './body', path: 'body.ashfox' },
  { subpath: './mount', path: 'mount.ashfox' },
] as const;

export const moduleSources = (overrides: Readonly<Record<string, string>> = {}) => [
  { path: 'dragon/rig.ashfox', source: overrides.rig ?? rig },
  { path: 'dragon/surface.ashfox', source: overrides.surface ?? surface },
  { path: 'dragon/body.ashfox', source: overrides.body ?? body },
  { path: 'dragon/mount.ashfox', source: overrides.mount ?? mount },
];

export const workspaceFor = (
  rootSource: string,
  overrides: Readonly<Record<string, string>> = {},
  extraFiles: readonly {
    readonly path: string;
    readonly source: string;
  }[] = [],
): AuthoredAssetWorkspace => {
  const extraModules = extraFiles
    .filter((file) => file.path !== 'dragon/main.ashfox')
    .map((file) => {
      const relative = file.path.replace(/^dragon\//u, '').replace(/\.ashfox$/u, '');
      return { subpath: './' + relative, path: relative + '.ashfox' };
    });
  return workspaceFixture(
    [
      {
        path: 'dragon/main.ashfox',
        source: rootSource.replace(/^(model|module) package \{/m, '$1 boss {'),
      },
      ...moduleSources(overrides),
      ...extraFiles,
    ],
    {
      root: 'dragon',
      packageName: 'dragon',
      entries: [{ name: 'boss', path: 'main.ashfox' }],
      modules: [...moduleDefinitions, ...extraModules],
    },
  );
};

export const workspaceFailure = (workspace: AuthoredAssetWorkspace): AssetHirResult => {
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'dragon',
    entryName: 'boss',
  });
  if (resolved.ok) return buildAssetHir(resolved.value.closure);
  return {
    ok: false,
    diagnostics: resolved.diagnostics.map((item) => ({
      severity: 'error' as const,
      code: item.code,
      message: item.message,
      path: item.source?.path ?? '',
      span: sourceSpan('', item.source?.start.offset ?? 0, item.source?.end.offset ?? 0),
    })),
  };
};

export const compileWorkspace = (
  rootSource: string,
  overrides: Readonly<Record<string, string>> = {},
): AssetHirResult => workspaceFailure(workspaceFor(rootSource, overrides));

export const codes = (source: string, path = 'test.ashfox'): string[] =>
  parseAssetSource(source, path).diagnostics.map((entry) => entry.code);
