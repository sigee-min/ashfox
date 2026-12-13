import { type DiagnosticDetails } from '@ashfox/internal-contracts';
import type { ProgramTextureDecl } from '../../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../../project/source/contract';
import { TEXTURE_MAX_RESOLUTION } from '../../../../textures/limits';
import type { AssetTexelValue, TypedSurface } from '../contract';
import type { AssetTextureIssue } from './contract';
import {
  createTextureExpressionContext,
  toSafeNumber,
  type TextureExpressionContext,
} from './expressions';

export type TextureReporter = {
  readonly path: string;
  readonly owner: SourceSpan;
  readonly issue: AssetTextureIssue;
  bad: boolean;
  sinkFailed: boolean;
  report: (
    span: SourceSpan,
    code: string,
    message: string,
    hint?: string,
    details?: DiagnosticDetails,
  ) => void;
};

export const createTextureReporter = (
  path: string,
  owner: SourceSpan,
  issue: AssetTextureIssue,
): TextureReporter => {
  const result: TextureReporter = {
    path,
    owner,
    bad: false,
    sinkFailed: false,
    report: (span, code, message, hint, details) =>
      result.issue(path, span, code, message, hint, details),
    issue: (sourcePath, span, code, message, hint, details) => {
      result.bad = true;
      try {
        issue(sourcePath, span, code, message, hint, details);
      } catch (error) {
        result.sinkFailed = true;
        throw error;
      }
    },
  };
  return result;
};

export const propertyIssue =
  (report: TextureReporter): AssetTextureIssue =>
  (_path, span, code, message, hint, details): void =>
    report.report(span, code, message, hint, details);

export const ownEntries = <T>(value: Readonly<Record<string, T>>): readonly [string, T][] =>
  Object.keys(value)
    .sort()
    .map((key) => [key, value[key]!] as [string, T]);

export const integerContract = (
  value: AssetTexelValue,
  report: TextureReporter,
  span: SourceSpan,
  label: string,
): number | null => {
  const exact = value === null || typeof value !== 'object' ? null : value.value;
  if (
    exact === null ||
    typeof exact !== 'object' ||
    typeof exact.numerator !== 'bigint' ||
    typeof exact.denominator !== 'bigint' ||
    typeof exact.unit !== 'string'
  ) {
    report.report(span, 'asset.texture.invalid-contract', label + ' is malformed.');
    return null;
  }
  if (exact.unit !== 'texel' || exact.denominator !== 1n) {
    report.report(span, 'asset.texture.invalid-contract', label + ' must be an integral texel.');
    return null;
  }
  const converted = toSafeNumber(exact.numerator);
  if (converted === null || converted <= 0 || converted > TEXTURE_MAX_RESOLUTION) {
    report.report(span, 'asset.texture.invalid-contract', label + ' is outside the atlas limit.');
    return null;
  }
  return converted;
};

export const surfacePayload = (
  surface: TypedSurface,
  report: TextureReporter,
): ProgramTextureDecl | null => {
  const source = surface.textureSource;
  if (
    source === null ||
    typeof source !== 'object' ||
    source.payload === null ||
    typeof source.payload !== 'object' ||
    !Array.isArray(source.payload.statements)
  ) {
    report.report(
      source?.span ?? surface.span,
      'asset.missing-surface-texture',
      'A concrete surface must directly own a texture payload.',
    );
    return null;
  }
  return source.payload;
};

export const expressionContextFor = (
  surface: TypedSurface,
  path: string,
  report: TextureReporter,
): TextureExpressionContext =>
  createTextureExpressionContext(path, surface.span, propertyIssue(report));
