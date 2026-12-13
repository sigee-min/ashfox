import type { WorkspaceCompilationFile } from '../../../project/workspace/closure';
import type { HirIssue } from './hirValues';
export const directNames = (file: WorkspaceCompilationFile) =>
  new Set(file.unit.imports.filter((i) => i.binding === 'direct').map((i) => i.alias));
export const validateBindings = (
  file: WorkspaceCompilationFile,
  files: ReadonlyMap<string, WorkspaceCompilationFile>,
  imports: ReadonlyMap<string, string> | undefined,
  issue: HirIssue,
) => {
  const names = new Set(file.unit.declarations.map((d) => d.id));
  for (const item of file.unit.imports) {
    if (item.binding !== 'direct') continue;
    const target = imports?.get(item.alias);
    if (!target || !files.get(target)?.exportedNames.includes(item.alias))
      issue(
        file.identity.path,
        item.span,
        'asset.unresolved-symbol',
        'Cannot import ' + item.alias + '.',
      );
    if (names.has(item.alias))
      issue(
        file.identity.path,
        item.span,
        'asset.duplicate-symbol',
        'Import conflicts with ' + item.alias + '.',
      );
  }
};
