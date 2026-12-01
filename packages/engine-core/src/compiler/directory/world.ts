import { evaluateWorldAudit, type WorldAuditReport } from '../../audit/world';
import { buildWorldGltfBundle, type WorldGltfBundle } from '../../export/targets/gltf/worldGltf';
import type { DirectoryFile } from '../../project/directory/contract';
import { parseWorldSource, type WorldSourceUnit } from '../../project/world';
import { compileWorld, type WorldProduct } from '../world';

export interface DirectoryWorldCompiled {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly bundle: WorldGltfBundle;
  readonly audit: WorldAuditReport;
  readonly paths: ReadonlySet<string>;
}

/** Compiles a directory-workspace `world` entry into its voxel terrain product, GLB bundle, and audit. */
export const compileDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
): DirectoryWorldCompiled => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const world = compileWorld(unit);
  const bundle = buildWorldGltfBundle(world);
  const audit = evaluateWorldAudit(world, bundle);
  return {
    unit,
    world,
    bundle,
    audit,
    paths: new Set([entryPath]),
  };
};
