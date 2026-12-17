import { withNodeBytes } from '../export/hashguard';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { loadStdLibsCached } from './stdlibs';
import { createDirectoryWorkspaceCache } from '../../src/compiler/directory/workspace';
import { compileDirectoryStructure } from '../../src/compiler/directory/structure';
import { evaluateStructureQuality } from '../../src/audit/structure/evaluate';

// Independent entries share immutable library modules and their measured model profiles.
// Use a separate directory per input so a changed record never reuses a previous parse.
export const roomSeries = () => {
  const files = new Map(
    [...loadStdLibsCached()].map(([id, source]) => {
      const path = virtualLibraryLogicalPath(id);
      return [path, { path, source }];
    }),
  );
  const cache = createDirectoryWorkspaceCache();

  return (source: string, program?: string) => {
    const root = 'assets/case_' + files.size;
    if (program !== undefined) {
      const path = root + '/module/programs.ashfox';
      files.set(path, { path, source: program });
    }
    const path = root + '/structures/room.ashfox';
    files.set(path, { path, source });
    return withNodeBytes(
      () => compileDirectoryStructure(files, path, evaluateStructureQuality, [], cache).structure,
    );
  };
};
