// The generated Three.js SDK of a build, loaded as a host loads it.
import { REPO_ROOT } from './observecheck';
import fs from 'node:fs';
import path from 'node:path';

import { createRequire } from 'node:module';
import ts from 'typescript';

const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
// The ESM build, so that the SDK and a loader of three share one instance.
const THREE = repoRequire(path.join(REPO_ROOT, 'node_modules/three/build/three.module.js'));

export const loadThreeSdk = (sdkDir: string) => {
  const source = fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8');
  const js = ts
    .transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    })
    .outputText.replace(
      /typeof import\.meta !== ["']undefined["'] \? \(import\.meta\.url \?\? ["']["']\) : ["']["']/g,
      '""',
    );
  const mod = { exports: {} as Record<string, unknown> };
  const installed = createRequire(path.resolve(sdkDir, 'ashfox-three.ts'));
  const sdkRequire = (id: string) =>
    id === 'three' ? THREE : id.startsWith('.') ? installed(id) : repoRequire(id);
  new Function('exports', 'require', 'module', js)(mod.exports, sdkRequire, mod);
  return mod.exports.createAshfoxRuntime as (opts: Record<string, unknown>) => any;
};
