import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedLook } from '../../../../library/sdk/spec/look';
import { compileWorld, type WorldProduct } from '../../src/compiler/world';
import { resolveWorldLook } from '../../src/compiler/world/atmoLook';
import type { WorldCompileInputs } from '../../src/compiler/world/compileCatalogs';
import { WORLD_LOOK_STD_MODULE, virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import type { WorldSourceUnit } from '../../src/project/world/contract';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

/** Reads `library/std/**` from the repository; `extra` workspace sources win. */
const repoSource =
  (extra: ReadonlyMap<string, string>) =>
  (logicalPath: string): string | undefined => {
    const own = extra.get(logicalPath);
    if (own !== undefined) return own;
    if (!logicalPath.startsWith('library/std/')) return undefined;
    const file = path.join(REPO_ROOT, logicalPath);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  };

/** The std look presets module as a directory-compile virtual library (`compileDirectoryWorkspace` libs). */
export const STD_LOOK_LIBRARY: ReadonlyMap<string, string> = new Map([
  [
    WORLD_LOOK_STD_MODULE,
    fs.readFileSync(path.join(REPO_ROOT, virtualLibraryLogicalPath(WORLD_LOOK_STD_MODULE)), 'utf8'),
  ],
]);

/** Resolves a test world's look against the repository std look presets (plus `extra` modules). */
export const testWorldLook = (
  unit: WorldSourceUnit,
  entryPath = `${unit.id}.ashfox`,
  extra: ReadonlyMap<string, string> = new Map(),
): ResolvedLook => resolveWorldLook(unit, entryPath, repoSource(extra)).look;

/** Compiles a parsed test world with its resolved std look (no imports unless `inputs` names them). */
export const compileWithStdLook = (
  unit: WorldSourceUnit,
  inputs: Omit<WorldCompileInputs, 'look'> = { structures: new Map(), file: `${unit.id}.ashfox` },
): WorldProduct => compileWorld(unit, { ...inputs, look: testWorldLook(unit, inputs.file) });
