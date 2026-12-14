import { joinPackagePath } from '../../project/directory/closure';
import type { DirectoryWorkspace } from '../../project/directory/contract';
import { sliceWorkspacePackages } from '../../project/directory/slice';

// A structure-only model may be declared as a module. Select it as the root
// of its own package without exposing it twice in the sealed manifest.
export const selectCustomEntry = (
  packages: DirectoryWorkspace['packages'],
  modelPath: string,
  id: string,
  closurePaths: readonly string[],
) => {
  const sliced = sliceWorkspacePackages(packages, {
    keepEntryPaths: new Set([modelPath]),
    keepModulePaths: new Set(closurePaths),
  });
  const owner = sliced
    .filter((pkg) => !pkg.root || modelPath.startsWith(pkg.root + '/'))
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (!owner) throw new Error(`Missing package for custom model: ${modelPath}`);
  const { entries, modules } = owner.manifest;
  const existing = entries.find((e) => joinPackagePath(owner.root, e.path) === modelPath);
  if (existing) return { packages: sliced, packageName: owner.name, entryName: existing.name };
  const module = modules.find((m) => joinPackagePath(owner.root, m.path) === modelPath);
  if (!module) throw new Error(`Undeclared custom model: ${modelPath}`);
  const manifest = {
    ...owner.manifest,
    entries: [{ name: id, path: module.path }],
    modules: modules.filter((m) => m !== module),
  };
  return {
    packages: sliced.map((pkg) => (pkg === owner ? { ...owner, manifest } : pkg)),
    packageName: owner.name,
    entryName: id,
  };
};
