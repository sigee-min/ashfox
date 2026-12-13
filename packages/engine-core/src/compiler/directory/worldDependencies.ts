import { lexProgramSource } from '../../project/program/syntax/lex';
import { parseStructureSource } from '../../project/structure';
import type { StructureSourceUnit } from '../../project/structure/contract';
import { failWorldImport } from '../../project/world/parseSpec';
import { readUnit } from './cache';
import { resolveStructureImportPath } from './structureCustom';

export type StructureUnits = ReadonlyMap<string, StructureSourceUnit>;

export interface StructureSources {
  readonly readSource: (path: string) => string | undefined;
  readonly units: Map<string, StructureSourceUnit> | undefined;
}

export const collectStructureUnits = (
  entryPath: string,
  rootUnit: StructureSourceUnit,
  sources: StructureSources,
): StructureUnits => {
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
      if (lexProgramSource(depSource).tokens[2]?.value === 'model') continue;
      const parsed = readUnit(sources.units, parseStructureSource, depSource, depPath);
      units.set(depPath, parsed);
      queue.push({ owner: depPath, unit: parsed });
    }
  }
  return units;
};
