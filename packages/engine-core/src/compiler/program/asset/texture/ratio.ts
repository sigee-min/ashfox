import type { ProgramProperty } from '../../../../project/program/syntax/contract';
import { PBR_PROPERTY } from '../../../../project/program/syntax/contract';
import { docsHint } from '../../../../project/source/suggest';
import type { TextureExpressionContext } from './expressions';
import type { TextureReporter } from './report';

type RatioUse = 'Edge strength' | 'Gradient soft' | 'AO strength' | 'PBR';

const acceptsRatioUnit = (unit: string, pbr: boolean): boolean =>
  unit === 'ratio' || (pbr && unit === 'plain');

/** Keep the authored fraction exact until both inclusive bounds are established. */
export const readBoundedRatio = <T extends number | undefined>(
  entry: ProgramProperty | undefined,
  defaultValue: T,
  use: RatioUse,
  context: TextureExpressionContext,
  report: TextureReporter,
): number | T | null => {
  if (entry === undefined) return defaultValue;
  const pbr = use === 'PBR';
  const value = pbr
    ? context.evaluateChoice(entry.value, 'ratio', undefined)
    : context.evaluate(entry.value, 'ratio');
  const invalid = (reason: string): null => {
    if (pbr) {
      report.report(
        entry.value.span,
        'asset.texture.invalid-pbr',
        `PBR property "${entry.name}" ${reason}`,
        docsHint('surface'),
      );
    } else {
      report.report(entry.value.span, 'asset.texture.invalid-ratio', `${use} ${reason}`);
    }
    return null;
  };
  if (
    value?.kind !== 'number' ||
    !acceptsRatioUnit(value.value.unit, pbr) ||
    value.value.denominator <= 0n
  ) {
    return invalid('requires a ratio.');
  }
  const { numerator, denominator } = value.value;
  const variation = entry.name === PBR_PROPERTY.roughnessVariation;
  const exceedsLimit = variation ? numerator * 10n > denominator * 3n : numerator > denominator;
  if (numerator < 0n || exceedsLimit) {
    return invalid(`must be between 0 and ${variation ? '0.3' : '1'}.`);
  }
  const ratio = Number(numerator) / Number(denominator);
  return pbr ? Math.round(ratio * 10_000) / 10_000 : ratio;
};
