import {
  ASHFOX_TOP_KINDS,
  compareText,
  findDocsTopic,
  SHORT_TO_DESIGN_UNIT,
  type FieldType,
  type LanguageDescription,
  type LanguageUnit,
} from '@ashfox/internal-contracts';
import { effectSchemas } from '@ashfox/audio-core';
import { deepFreeze } from '../../../immutable';
import { worldDeclarations } from '../../world/intent/language';
import { LANGUAGE_SCHEMAS } from './schemas';

const unitIds: readonly LanguageUnit[] = [...ASHFOX_TOP_KINDS, 'world'];

const recordTarget = (type: FieldType): string | undefined => {
  if (type.kind === 'list') return recordTarget(type.of);
  return type.kind === 'record' ? type.schema : undefined;
};

export const describeLanguage = (): LanguageDescription => {
  const schemas = [
    ...Object.values(LANGUAGE_SCHEMAS),
    ...worldDeclarations(),
    ...effectSchemas,
  ].sort((a, b) => compareText(a.id, b.id));
  const parents = new Map<string, string[]>();
  const declarations = schemas.map((schema) => {
    const children = new Set<string>();
    for (const field of Object.values(schema.fields)) {
      const target = recordTarget(field.type);
      if (target) children.add(target);
    }
    for (const child of children) {
      const ids = parents.get(child) ?? [];
      ids.push(schema.id);
      parents.set(child, ids);
    }
    return { ...schema, children: [...children].sort(compareText) };
  });
  return deepFreeze({
    schemaVersion: 1,
    units: unitIds.map((id) => ({
      id,
      doc:
        id === 'module'
          ? 'Reusable declarations shared through imports and exports.'
          : findDocsTopic(id)!.description,
    })),
    suffixes: SHORT_TO_DESIGN_UNIT,
    declarations: declarations.map((schema) => ({
      ...schema,
      parents: parents.get(schema.id) ?? [],
    })),
  });
};
