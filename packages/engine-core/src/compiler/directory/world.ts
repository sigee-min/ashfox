import { evaluateWorldAudit, type WorldAuditReport } from '../../audit/world';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../export/targets/gltf/world/worldGltf';
import type { DirectoryFile } from '../../project/directory/contract';
import { parseWorldSource, type WorldSourceUnit } from '../../project/world';
import { compileWorld, type WorldProduct } from '../world';

interface DirectoryWorldCompiled {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly bundle: WorldGltfBundle;
  readonly audit: WorldAuditReport;
  readonly paths: ReadonlySet<string>;
}

interface DirectoryWorldPrepared {
  readonly unit: WorldSourceUnit;
  readonly world: WorldProduct;
  readonly paths: ReadonlySet<string>;
}

/** Parses and compiles a directory-workspace `world` entry without building GLB chunk artifacts. */
export const prepareDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
): DirectoryWorldPrepared => {
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing world entry file: ${entryPath}`);
  const unit = parseWorldSource(file.source, entryPath);
  const paths: ReadonlySet<string> = new Set([entryPath]);
  const world = compileWorld(unit);
  return { unit, world, paths };
};

/** Compiles a directory-workspace `world` entry into its voxel terrain product, GLB bundle, and audit. */
export const compileDirectoryWorld = (
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
): DirectoryWorldCompiled => {
  const { unit, world, paths } = prepareDirectoryWorld(filesByPath, entryPath);
  const bundle = buildWorldGltfBundle(world);
  const audit = evaluateWorldAudit(world, bundle);
  return {
    unit,
    world,
    bundle,
    audit,
    paths,
  };
};
