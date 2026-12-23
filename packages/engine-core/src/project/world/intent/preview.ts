/**
 * Owner: #3715 (the named views of a world).
 * Guarantees: a preview is the shared `preview` declaration with its camera checks, and no part
 * of the plan: `worldGeometrySource` is the source without it.
 */
import { cameraFieldError, type CameraOverrides } from '../../../../../library/sdk/spec/camera';
import { validateSinglePreview, type RawDeclaredPreview } from '../../directory/previewDecl';
import { lexProgramSource } from '../../program/syntax/lex';
import { sourceFailures } from '../../source/failure';
import type { ParsedWorldBlock } from './parse';
import type { DiagSink } from './types';

/** The declaration that capture reads, from the values of one preview block and its lens. */
export const worldPreview = (
  block: ParsedWorldBlock,
  properties: Readonly<Record<string, unknown>>,
  lens: Readonly<Record<string, unknown>> | undefined,
  fail: DiagSink,
): RawDeclaredPreview => {
  for (const [key, value] of Object.entries(lens ?? {})) {
    const error = cameraFieldError(key, value);
    const { span } = block.camera!.fields[key]!;
    if (error) fail('world.invalid-camera', error, span, 'See camera in the grammar card.');
  }
  const spans = Object.entries(block.fields).map(([key, field]) => [key, field.span] as const);
  const raw: RawDeclaredPreview = {
    name: block.name,
    properties,
    fieldSpans: { ...Object.fromEntries(spans), '': block.span },
    ...(lens && { camera: lens as CameraOverrides }),
  };
  try {
    validateSinglePreview('world', raw, new Set(), block.name);
  } catch (error) {
    const failures = sourceFailures(error);
    if (!failures) throw error;
    for (const { code, message, location, hint } of failures)
      fail(code, message, location?.span ?? block.span, hint ?? 'Fix this preview.');
  }
  return raw;
};

/**
 * A world source without its preview blocks and the space before each. The dependency digest of a
 * plan hashes this in place of the entry file, so that a new view does not change the digest.
 */
export const worldGeometrySource = (source: string): string => {
  const { tokens } = lexProgramSource(source);
  const kept: string[] = [];
  let [depth, from, start] = [0, 0, -1];
  for (const [at, token] of tokens.entries()) {
    const opens = token.kind === 'identifier' && token.value === 'preview';
    if (depth === 1 && opens && tokens[at + 2]?.value === '{') start = token.span.start.offset;
    if (token.kind !== 'symbol') continue;
    if (token.value === '{') depth += 1;
    else if (token.value === '}' && --depth === 1 && start >= 0) {
      kept.push(source.slice(from, start).trimEnd());
      [from, start] = [token.span.end.offset, -1];
    }
  }
  return kept.join('') + source.slice(from);
};
