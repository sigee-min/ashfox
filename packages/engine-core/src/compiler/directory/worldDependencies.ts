import type { WorldSourceUnit } from '../../project/world';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { parseStructureSource } from '../../project/structure';
import type { StructureSourceUnit } from '../../project/structure/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import { readUnit, type DirectoryWorkspaceCache } from './cache';
import type { DirectoryWorkspace } from '../../project/directory/contract';
import type { CompiledModel } from '../../model/compiled';
import { qualifyCustomAssetKey, type EmissiveAliases } from '../structure/contract';
import { collectEmissiveAliases } from '../structure/mesh/lighting';
import { compileImportedModel, resolveStructureImportPath } from './structureCustom';

export interface StructureDependencies {
  readonly units: ReadonlyMap<string, StructureSourceUnit>;
  readonly profiles: ReadonlyMap<string, ReturnType<typeof compileImportedModel>['profile']>;
  readonly emissiveAliases: EmissiveAliases;
}

export const worldModelResolver = (
  readSource: StructureSources['readSource'],
  packages: DirectoryWorkspace['packages'],
  paths: Set<string>,
  cache?: Pick<DirectoryWorkspaceCache, 'customModels' | 'assetUnits'>,
) => {
  const models = cache?.customModels ?? new Map();
  const assets = cache?.assetUnits ?? new Map();
  return (path: string) => compileImportedModel(path, packages, readSource, models, paths, assets);
};

export interface StructureSources {
  readonly paths?: Set<string>;
  readonly readSource: (path: string) => string | undefined;
  readonly resolveModel: (path: string) => ReturnType<typeof compileImportedModel>;
  readonly units: Map<string, StructureSourceUnit> | undefined;
}

export const collectStructureDependencies = (
  entryPath: string,
  rootUnit: StructureSourceUnit,
  sources: StructureSources,
): StructureDependencies => {
  const profiles = new Map<string, ReturnType<typeof compileImportedModel>['profile']>();
  const customModels: Record<string, CompiledModel> = {};
  const units = new Map<string, StructureSourceUnit>([[entryPath, rootUnit]]);
  const queue: {
    readonly owner: string;
    readonly unit: StructureSourceUnit;
  }[] = [{ owner: entryPath, unit: rootUnit }];
  while (queue.length > 0) {
    const { owner, unit } = queue.pop()!;
    for (const imp of unit.imports) {
      const depPath = resolveStructureImportPath(owner, imp);
      if (units.has(depPath)) continue;
      const depSource = sources.readSource(depPath);
      if (depSource === undefined) {
        return failWorldImport(owner, imp.pathSpan, 'structure dependency', imp.path);
      }
      if (lexProgramSource(depSource).tokens[2]?.value === 'model') {
        const key = qualifyCustomAssetKey(owner, imp.alias);
        const { model, profile } = sources.resolveModel(depPath);
        customModels[key] = model;
        profiles.set(key, profile);
        continue;
      }
      const parsed = readUnit(sources.units, parseStructureSource, depSource, depPath);
      sources.paths?.add(depPath);
      units.set(depPath, parsed);
      queue.push({ owner: depPath, unit: parsed });
    }
  }
  return { units, profiles, emissiveAliases: collectEmissiveAliases(customModels) };
};

export const readWorldStructure = (
  entryPath: string,
  imp: WorldSourceUnit['entryImports'][number],
  sources: StructureSources,
) => {
  let path: string;
  try {
    path = resolveStructureImportPath(entryPath, imp.path);
  } catch {
    return failWorldImport(entryPath, imp.span, 'relative .ashfox structure path', imp.path);
  }
  const source = sources.readSource(path);
  if (source === undefined) {
    return failWorldImport(entryPath, imp.span, 'workspace structure source', imp.path);
  }
  const structure = readUnit(sources.units, parseStructureSource, source, path);
  if (structure.kind !== 'structure' || structure.size === null) {
    return failWorldImport(entryPath, imp.span, 'structure with a declared size', imp.path);
  }
  return { path, structure };
};
