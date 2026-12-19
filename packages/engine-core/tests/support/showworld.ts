import { prepareWorldWorkspaceEntry } from '../../src/compiler/directory/compileWorld';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from './showcasecache';

/** Compiles a showcase world with its real buildings and compiled prop models. */
export const compileShowcaseWorld = (id: string): WorldProduct => {
  const { cfg, files } = loadSlicedShowcaseWorkspace({ worlds: [id] });
  const result = prepareWorldWorkspaceEntry(cfg, files, loadStdLibsCached());
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.world;
};
