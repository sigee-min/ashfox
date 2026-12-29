import {
  MATERIAL_EFFECTS,
  checkMaterialPreset,
  type MaterialPreset,
  type MaterialSlot,
} from '../../../../../library/sdk/spec/materialEffects';
import type { ProgramExpr, ProgramProperty } from '../../../project/program/syntax/contract';
import type { TextureExpressionContext } from './textureBinding';
import type { PreparedTexture } from './textureCompose';

function materialRows(value: ProgramExpr, context: TextureExpressionContext) {
  if (value.kind !== 'vector') throw new Error('Expected control tuple');
  const rows = value.values[0]?.kind === 'vector' ? value.values : [value];
  return rows.map((row) => {
    if (row.kind !== 'vector') throw new Error('Expected keyframe tuple');
    return row.values.map((control) => {
      const scalar = context.evaluateChoice(control, 'ratio', undefined);
      if (scalar?.kind !== 'number' || !['plain', 'ratio'].includes(scalar.value.unit))
        throw new Error('Expected a scalar material control');
      return Number(scalar.value.numerator) / Number(scalar.value.denominator);
    });
  });
}

export function bindMaterialEffects(
  properties: readonly ProgramProperty[] | undefined,
  context: TextureExpressionContext,
  texture: PreparedTexture,
): { materialEffects?: MaterialPreset } {
  const slots: MaterialPreset = {};
  for (const field of properties ?? []) {
    if (!Object.hasOwn(MATERIAL_EFFECTS, field.name)) continue;
    try {
      if (texture.emissionOnly !== undefined)
        throw new Error('Emission-only materials cannot bind surface effects');
      const id = field.name as MaterialSlot;
      const rows = materialRows(field.value, context);
      checkMaterialPreset({ [id]: rows });
      slots[id] = rows;
    } catch (error) {
      context.report.report(field.span, 'asset.texture.invalid-effect', String(error));
    }
  }
  return Object.keys(slots).length ? { materialEffects: slots } : {};
}
