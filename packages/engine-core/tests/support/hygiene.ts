import { compileDirectoryWorkspace } from './camera';

export const compileFiles = (entry: string, files: readonly { path: string; source: string }[]) => {
  const entryFile = files.find((f) => f.path === entry);
  const entryMatch = entryFile?.source.match(/\bmodel\s+(\S+)/u);
  const entryName = entryMatch?.[1] ?? 'hygiene';
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'hygiene',
    packages: [
      {
        name: 'hygiene',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entryName, path: entry }],
          modules: files
            .filter((f) => f.path !== entry)
            .map((f) => ({
              path: f.path,
              subpath: `./${f.path.replace(/\.ashfox$/u, '')}`,
            })),
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  return compileDirectoryWorkspace(
    cfg,
    files.map((f) => ({ path: `assets/models/${f.path}`, source: f.source })),
  );
};

export const diagnosticCodes = (result: ReturnType<typeof compileFiles>): string[] => {
  if (result.ok) return [];
  const codes: string[] = [];
  for (const d of result.diagnostics) {
    codes.push(d.code);
    if (!d.message.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(d.message) as Array<{ code?: string }>;
      for (const inner of parsed) {
        if (inner.code) codes.push(inner.code);
      }
    } catch {
      // ignore non-json message
    }
  }
  return codes;
};

export const minRig = `  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton Skel : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }`;
