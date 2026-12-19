import {
  ashfoxNumberRatio,
  declFailure,
  readDeclaration,
  type DeclSchema,
} from '@ashfox/internal-contracts';
import type { AshfoxExpr, AshfoxMapEntry } from './blockAst';
import {
  DEFAULT_SURFACE_EMISSION_RADIUS_M,
  EMISSION_PROFILE_NAMES,
  freezeEmission,
  isFiniteEmission,
  normalizeLegacyEmissionProfile,
  type EmissionRecord,
} from './emission';

type EmissionDiagnostic = ReturnType<typeof declFailure>;

const readNumberExpr = (expr: AshfoxExpr): number | undefined => {
  if (expr.kind === 'scalar') return Number.isFinite(expr.value) ? expr.value : undefined;
  if (expr.kind === 'number') {
    if (expr.denominator === 0n) return undefined;
    const n = ashfoxNumberRatio(expr);
    return Number.isFinite(n) ? n : undefined;
  }
  if (expr.kind === 'unary' && (expr.operator === '-' || expr.operator === '+')) {
    const inner = readNumberExpr(expr.operand);
    return inner === undefined ? undefined : expr.operator === '-' ? -inner : inner;
  }
  return undefined;
};

const readColorTuple = (expr: AshfoxExpr): readonly [number, number, number] | undefined => {
  if (expr.kind !== 'tuple' || expr.elements.length !== 3) return undefined;
  const r = readNumberExpr(expr.elements[0]!);
  const g = readNumberExpr(expr.elements[1]!);
  const b = readNumberExpr(expr.elements[2]!);
  if (r === undefined || g === undefined || b === undefined) return undefined;
  return [r, g, b];
};

const emissionDiagnostic = (
  message: string,
  span: AshfoxMapEntry['span'],
  actual: string,
): EmissionDiagnostic =>
  declFailure('design.invalid-declaration', message, span, {
    expected: { type: 'emission' },
    actual,
    docs: 'ashfox docs schema emission --json',
  });

const isNumberTriple = (value: unknown): value is readonly [number, number, number] =>
  Array.isArray(value) &&
  value.length === 3 &&
  typeof value[0] === 'number' &&
  typeof value[1] === 'number' &&
  typeof value[2] === 'number';

const toEmissionRecord = (value: Readonly<Record<string, unknown>>): EmissionRecord | undefined => {
  const { intensity, color, radius } = value;
  if (typeof intensity !== 'number' || typeof radius !== 'number' || !isNumberTriple(color)) {
    return undefined;
  }
  const candidate: EmissionRecord = { intensity, color, radius };
  return isFiniteEmission(candidate)
    ? freezeEmission(candidate.intensity, candidate.color, candidate.radius)
    : undefined;
};

const readNumericSurfaceEmission = (
  emissiveEntry: AshfoxMapEntry,
  legacyColorEntry: AshfoxMapEntry | undefined,
  diagnostics: EmissionDiagnostic[],
): EmissionRecord | undefined => {
  const intensity = readNumberExpr(emissiveEntry.value);
  if (intensity === undefined || intensity < 0) {
    diagnostics.push(
      emissionDiagnostic(
        'Expected finite nonnegative emission intensity.',
        emissiveEntry.value.span,
        String(intensity ?? emissiveEntry.value.kind),
      ),
    );
    return undefined;
  }
  let color: readonly [number, number, number] = [1, 1, 1];
  if (legacyColorEntry) {
    const parsed = readColorTuple(legacyColorEntry.value);
    if (!parsed || parsed.some((c) => c < 0)) {
      diagnostics.push(
        emissionDiagnostic(
          'Expected 3 finite nonnegative linear RGB values for emission_color.',
          legacyColorEntry.value.span,
          legacyColorEntry.value.kind,
        ),
      );
      return undefined;
    }
    color = parsed;
    if (intensity === 0 && (color[0] > 0 || color[1] > 0 || color[2] > 0)) {
      diagnostics.push(
        emissionDiagnostic(
          'Contradictory emission: non-zero emission_color with zero emissive intensity.',
          legacyColorEntry.span,
          'emission_color',
        ),
      );
      return undefined;
    }
  }
  return freezeEmission(intensity, color, intensity > 0 ? DEFAULT_SURFACE_EMISSION_RADIUS_M : 0);
};

const validateOrphanEmissionColor = (
  legacyColorEntry: AshfoxMapEntry,
  diagnostics: EmissionDiagnostic[],
): void => {
  const parsed = readColorTuple(legacyColorEntry.value);
  if (!parsed || parsed.some((c) => c < 0)) {
    diagnostics.push(
      emissionDiagnostic(
        'Expected 3 finite nonnegative linear RGB values for emission_color.',
        legacyColorEntry.value.span,
        legacyColorEntry.value.kind,
      ),
    );
  } else if (parsed[0] > 0 || parsed[1] > 0 || parsed[2] > 0) {
    diagnostics.push(
      emissionDiagnostic(
        'Contradictory emission: emission_color declared without positive emissive intensity.',
        legacyColorEntry.span,
        'emission_color',
      ),
    );
  }
};

const parseEmissionRecordMap = (
  expr: Extract<AshfoxExpr, { readonly kind: 'map' }>,
  legacyColorEntry: AshfoxMapEntry | undefined,
  diagnostics: EmissionDiagnostic[],
  schemas: Readonly<Record<string, DeclSchema>>,
  imports: ReadonlySet<string>,
): EmissionRecord | undefined => {
  if (legacyColorEntry) {
    diagnostics.push(
      emissionDiagnostic(
        'Contradictory emission: cannot combine emissive record with legacy emission_color.',
        legacyColorEntry.span,
        'emission_color',
      ),
    );
    return undefined;
  }
  const parsed = readDeclaration('emission', expr, { schemas, imports });
  diagnostics.push(...parsed.diagnostics);
  if (!parsed.value) return undefined;
  const record = toEmissionRecord(parsed.value);
  if (!record) {
    diagnostics.push(
      emissionDiagnostic(
        'Emission record values must be finite and nonnegative.',
        expr.span,
        'emission',
      ),
    );
  }
  return record;
};

const parseEmissionProfilePath = (
  expr: Extract<AshfoxExpr, { readonly kind: 'path' }>,
  legacyColorEntry: AshfoxMapEntry | undefined,
  diagnostics: EmissionDiagnostic[],
): EmissionRecord | undefined => {
  if (legacyColorEntry) {
    diagnostics.push(
      emissionDiagnostic(
        'Contradictory emission: cannot combine named emissive profile with legacy emission_color.',
        legacyColorEntry.span,
        'emission_color',
      ),
    );
    return undefined;
  }
  const profile = normalizeLegacyEmissionProfile(expr.value);
  if (!profile) {
    diagnostics.push(
      declFailure(
        'design.invalid-declaration',
        `Unknown emissive profile "${expr.value}". Expected emission record or one of ${EMISSION_PROFILE_NAMES.join(', ')}.`,
        expr.span,
        {
          expected: { type: 'emission', allowed: EMISSION_PROFILE_NAMES },
          actual: expr.value,
          docs: 'ashfox docs schema emission --json',
        },
      ),
    );
  }
  return profile;
};

const parseEmissionEntry = (
  schemaId: 'block' | 'surface',
  emissiveEntry: AshfoxMapEntry | undefined,
  legacyColorEntry: AshfoxMapEntry | undefined,
  diagnostics: EmissionDiagnostic[],
  schemas: Readonly<Record<string, DeclSchema>>,
  imports: ReadonlySet<string>,
): EmissionRecord | undefined => {
  if (!emissiveEntry) {
    if (legacyColorEntry && schemaId === 'surface') {
      validateOrphanEmissionColor(legacyColorEntry, diagnostics);
    }
    return undefined;
  }
  const expr = emissiveEntry.value;
  if (expr.kind === 'map') {
    return parseEmissionRecordMap(expr, legacyColorEntry, diagnostics, schemas, imports);
  }
  if (expr.kind === 'path') {
    return parseEmissionProfilePath(expr, legacyColorEntry, diagnostics);
  }
  if (
    schemaId === 'surface' &&
    (expr.kind === 'number' || expr.kind === 'scalar' || expr.kind === 'unary')
  ) {
    return readNumericSurfaceEmission(emissiveEntry, legacyColorEntry, diagnostics);
  }
  diagnostics.push(
    emissionDiagnostic(
      schemaId === 'surface'
        ? 'Expected emissive { intensity, color, radius } record, named profile, or nonnegative number.'
        : 'Expected emissive { intensity, color, radius } record or named profile.',
      expr.span,
      expr.kind,
    ),
  );
  return undefined;
};

/**
 * Typed design reader hook for `block` and `surface`: validates all non-emission fields through
 * the shared `readDeclaration`, rejects invalid/non-finite/contradictory emission inputs, and
 * emits one normalized `EmissionRecord` on `value.emissive` (omitting legacy `emission_color`).
 */
export const readEmissionDesign = (
  schemaId: 'block' | 'surface',
  entries: readonly AshfoxMapEntry[],
  span: AshfoxMapEntry['span'],
  schemas: Readonly<Record<string, DeclSchema>>,
  imports: ReadonlySet<string>,
): ReturnType<typeof readDeclaration> => {
  const diagnostics: EmissionDiagnostic[] = [];
  let emissiveEntry: AshfoxMapEntry | undefined;
  let legacyColorEntry: AshfoxMapEntry | undefined;
  const rest: AshfoxMapEntry[] = [];
  for (const entry of entries) {
    if (entry.key === 'emissive') {
      if (emissiveEntry) {
        diagnostics.push(
          declFailure('design.invalid-declaration', 'Duplicate field emissive.', entry.span, {
            expected: { type: 'unique field' },
            actual: 'emissive',
          }),
        );
      }
      emissiveEntry = entry;
    } else if (schemaId === 'surface' && entry.key === 'emission_color') {
      if (legacyColorEntry) {
        diagnostics.push(
          declFailure('design.invalid-declaration', 'Duplicate field emission_color.', entry.span, {
            expected: { type: 'unique field' },
            actual: 'emission_color',
          }),
        );
      }
      legacyColorEntry = entry;
    } else {
      rest.push(entry);
    }
  }

  const normalized = parseEmissionEntry(
    schemaId,
    emissiveEntry,
    legacyColorEntry,
    diagnostics,
    schemas,
    imports,
  );
  const baseResult = readDeclaration(schemaId, { entries: rest, span }, { schemas, imports });
  diagnostics.push(...baseResult.diagnostics);
  if (diagnostics.length > 0 || !baseResult.value) {
    return Object.freeze({ value: null, diagnostics: Object.freeze(diagnostics) });
  }
  const merged: Record<string, unknown> = { ...(baseResult.value as Record<string, unknown>) };
  delete merged.emission_color;
  if (normalized) merged.emissive = normalized;
  else delete merged.emissive;
  return Object.freeze({ value: Object.freeze(merged), diagnostics: Object.freeze([]) });
};
