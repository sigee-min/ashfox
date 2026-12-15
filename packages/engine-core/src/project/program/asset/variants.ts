import {
  DEFAULT_WORKSPACE_LIMITS,
  WorkspaceSourceBudget,
  workspaceBudgetRule,
} from '../../workspace/limits';
import { SourceFailureError } from '../../source/failure';
import { modelSchemas } from '../syntax/modelSchema';
import type { DamageStateKind, ModelDamageStateMeta } from '../../../model/hitzone';
import { lexProgramSource, type ProgramToken } from '../syntax/lex';
import { expandStaticForTokens } from '@ashfox/internal-contracts/program';
import type { AssetVariantDecl } from './contract';
import { propertyValue } from './parserSupport';
import { parseAssetSource } from './parse';

export interface ElaboratedVariantSource {
  readonly baseModelId: string;
  readonly variantId: string;
  readonly modelId: string;
  readonly source: string;
  readonly damageState?: ModelDamageStateMeta;
}

interface ParsedVariantTokens {
  readonly id: string;
  readonly bindings: ReadonlyMap<string, readonly ProgramToken[]>;
}

const symbol = (token: ProgramToken | undefined) =>
  token?.kind === 'symbol' ? token.value : undefined;

const findMatchingBrace = (tokens: readonly ProgramToken[], openIdx: number): number | null => {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const val = symbol(tokens[i]);
    if (val === '{') depth += 1;
    else if (val === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return null;
};

const findBindingSemi = (
  tokens: readonly ProgramToken[],
  start: number,
  closeIdx: number,
): number => {
  let pDepth = 0;
  let bDepth = 0;
  for (let semi = start; semi < closeIdx; semi += 1) {
    const val = symbol(tokens[semi]);
    if (val === '(') pDepth += 1;
    else if (val === ')') pDepth = Math.max(0, pDepth - 1);
    else if (val === '[') bDepth += 1;
    else if (val === ']') bDepth = Math.max(0, bDepth - 1);
    else if (val === ';' && pDepth === 0 && bDepth === 0) return semi;
  }
  return closeIdx;
};

const extractVariantDamageMeta = ({
  properties,
}: AssetVariantDecl): Omit<ModelDamageStateMeta, 'baseId'> | undefined => {
  const stateExpr = propertyValue(properties, 'state');
  const vfxExpr = propertyValue(properties, 'break_vfx');
  const soundExpr = propertyValue(properties, 'break_sound');
  if (!stateExpr && !vfxExpr && !soundExpr) return undefined;
  const state: DamageStateKind =
    modelSchemas.variant.fields.state.type.values.find(
      (v) => stateExpr?.kind === 'name' && v === stateExpr.value,
    ) ?? 'intact';
  return Object.freeze({
    state,
    ...(vfxExpr?.kind === 'string' ? { breakVfx: vfxExpr.value } : {}),
    ...(soundExpr?.kind === 'string' ? { breakSound: soundExpr.value } : {}),
  });
};

const readVariantBindings = (
  tokens: readonly ProgramToken[],
  openIdx: number,
  closeIdx: number,
): ReadonlyMap<string, readonly ProgramToken[]> => {
  const bindings = new Map<string, readonly ProgramToken[]>();
  let i = openIdx + 1;
  while (i < closeIdx) {
    const key = tokens[i];
    if (key?.kind === 'identifier' && symbol(tokens[i + 1]) === '=') {
      const semi = findBindingSemi(tokens, i + 2, closeIdx);
      if (!Object.hasOwn(modelSchemas.variant.fields, key.value))
        bindings.set(key.value, tokens.slice(i + 2, semi));
      i = semi + 1;
      continue;
    }
    i += 1;
  }
  return bindings;
};

const findModelHeader = (
  tokens: readonly ProgramToken[],
): { readonly modelNameIndex: number; readonly modelBodyStart: number } | null => {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i]!.kind === 'identifier' && tokens[i]!.value === 'model') {
      const nameTok = tokens[i + 1];
      if (nameTok?.kind === 'identifier' && symbol(tokens[i + 2]) === '{') {
        return { modelNameIndex: i + 1, modelBodyStart: i + 2 };
      }
    }
  }
  return null;
};

const isVariantBlockAt = (tokens: readonly ProgramToken[], index: number, depth: number): boolean =>
  depth === 1 &&
  tokens[index]!.kind === 'identifier' &&
  tokens[index]!.value === 'variant' &&
  tokens[index + 1]?.kind === 'identifier' &&
  symbol(tokens[index + 2]) === '{';

const extractVariantsAndBase = (tokens: readonly ProgramToken[]) => {
  const header = findModelHeader(tokens);
  if (!header) return null;
  const variants: ParsedVariantTokens[] = [];
  const baseTokens: ProgramToken[] = tokens.slice(0, header.modelBodyStart + 1);
  let depth = 1;
  let i = header.modelBodyStart + 1;
  while (i < tokens.length && tokens[i]!.kind !== 'eof') {
    if (isVariantBlockAt(tokens, i, depth)) {
      const closeIdx = findMatchingBrace(tokens, i + 2);
      if (closeIdx === null) return null;
      variants.push({
        id: tokens[i + 1]!.value,
        bindings: readVariantBindings(tokens, i + 2, closeIdx),
      });
      i = closeIdx + 1;
      continue;
    }
    const val = symbol(tokens[i]);
    if (val === '{') depth += 1;
    else if (val === '}') depth -= 1;
    baseTokens.push(tokens[i]!);
    i += 1;
  }
  return { modelNameIndex: header.modelNameIndex, baseTokens, variants };
};

const NO_SPACE_BEFORE = new Set(['.', ';', ',', ':', ')', ']']);
const NO_SPACE_AFTER = new Set(['.', '(', '[']);
const NEWLINE_AFTER = new Set(['{', '}', ';']);

const variantWriter = (charge: (text: string) => void) => {
  const parts: string[] = [];
  let prev: ProgramToken | undefined;
  const emit = (tok: ProgramToken) => {
    const text = tok.kind === 'string' ? JSON.stringify(tok.value) : tok.value;
    let separator = '';
    if (prev !== undefined) {
      if (NEWLINE_AFTER.has(symbol(prev) ?? '')) separator = '\n';
      else if (!NO_SPACE_BEFORE.has(symbol(tok) ?? '') && !NO_SPACE_AFTER.has(symbol(prev) ?? ''))
        separator = ' ';
    }
    const part = separator + text;
    charge(part);
    parts.push(part);
    prev = tok;
  };
  return { emit, finish: () => parts.join('') };
};

const stepParenBracket = (
  val: string,
  pDepth: number,
  bDepth: number,
): readonly [number, number] | null => {
  if (val === '(') return [pDepth + 1, bDepth];
  if (val === '[') return [pDepth, bDepth + 1];
  if (val === ')') return pDepth === 0 && bDepth === 0 ? null : [pDepth - 1, bDepth];
  if (val === ']') return bDepth === 0 ? null : [pDepth, bDepth - 1];
  if (pDepth === 0 && bDepth === 0 && (val === ';' || val === ',' || val === '}')) return null;
  return [pDepth, bDepth];
};

const findRhsEnd = (tokens: readonly ProgramToken[], start: number): number => {
  let pDepth = 0;
  let bDepth = 0;
  let i = start;
  while (i < tokens.length) {
    const next = stepParenBracket(symbol(tokens[i]) ?? '', pDepth, bDepth);
    if (next === null) break;
    [pDepth, bDepth] = next;
    i += 1;
  }
  return i;
};

const canReplaceValueIdent = (
  tokens: readonly ProgramToken[],
  index: number,
  bindings: ReadonlyMap<string, readonly ProgramToken[]>,
): boolean => {
  const tok = tokens[index]!;
  if (tok.kind !== 'identifier' || !bindings.has(tok.value)) return false;
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  return symbol(prev) !== '.' && symbol(next) !== '=' && symbol(next) !== ':';
};

const stepVariantToken = (
  baseTokens: readonly ProgramToken[],
  i: number,
  depth: number,
  bindings: ReadonlyMap<string, readonly ProgramToken[]>,
  emit: (token: ProgramToken) => void,
): number => {
  const tok = baseTokens[i]!;
  if (
    depth >= 1 &&
    tok.kind === 'identifier' &&
    symbol(baseTokens[i + 1]) === '=' &&
    bindings.has(tok.value)
  ) {
    emit(tok);
    emit(baseTokens[i + 1]!);
    for (const token of bindings.get(tok.value)!) emit(token);
    return findRhsEnd(baseTokens, i + 2);
  }
  if (canReplaceValueIdent(baseTokens, i, bindings)) {
    for (const token of bindings.get(tok.value)!) emit(token);
  } else emit(tok);
  return i + 1;
};

const substituteForVariant = (
  baseTokens: readonly ProgramToken[],
  modelNameIndex: number,
  targetModelId: string,
  bindings: ReadonlyMap<string, readonly ProgramToken[]>,
  charge: (text: string) => void,
): string => {
  const { emit, finish } = variantWriter(charge);
  let inImport = false;
  let depth = 0;
  let i = 0;
  while (i < baseTokens.length) {
    const tok = baseTokens[i]!;
    if (i === modelNameIndex) {
      emit(Object.freeze({ ...tok, value: targetModelId }));
      i += 1;
      continue;
    }
    depth += symbol(tok) === '{' ? 1 : symbol(tok) === '}' ? -1 : 0;
    inImport = inImport || (tok.kind === 'identifier' && tok.value === 'import');
    if (inImport) {
      if (symbol(tok) === ';') inImport = false;
      emit(tok);
      i += 1;
      continue;
    }
    i = stepVariantToken(baseTokens, i, depth, bindings, emit);
  }
  return finish();
};

export const modelVariantId = (base: string, variant: string): string => `${base}_${variant}`;

export interface VariantPlan {
  readonly count: number;
  readonly emit: (charge: (text: string) => void) => readonly ElaboratedVariantSource[];
}

/** Imports remain unchanged and variant files stay beside their authoring source. */
export const planModelVariants = (
  source: string,
  path = 'main.ashfox',
): VariantPlan | undefined => {
  const parsed = parseAssetSource(source, path);
  if (parsed.diagnostics.length > 0 || parsed.unit?.kind !== 'asset') return undefined;
  const assembly = parsed.unit.declarations.find((d) => d.kind === 'asset');
  if (!assembly?.variants || assembly.variants.length === 0) return undefined;
  const lexed = lexProgramSource(source);
  if (lexed.diagnostics.length > 0) return undefined;
  const expanded = expandStaticForTokens(lexed.tokens);
  if (expanded.diagnostics.length > 0) return undefined;
  const extracted = extractVariantsAndBase(expanded.tokens);
  const declarations = assembly.variants;
  if (
    !extracted ||
    extracted.variants.length !== declarations.length ||
    extracted.variants.some((v, i) => v.id !== declarations[i]!.id)
  )
    return undefined;
  const baseModelId = parsed.unit.id;
  return {
    count: extracted.variants.length,
    emit: (charge) =>
      Object.freeze(
        extracted.variants.map((variant, index) => {
          const damageMeta = extractVariantDamageMeta(declarations[index]!);
          const modelId = modelVariantId(baseModelId, variant.id);
          const source = substituteForVariant(
            extracted.baseTokens,
            extracted.modelNameIndex,
            modelId,
            variant.bindings,
            charge,
          );
          const damageState: ModelDamageStateMeta | undefined = damageMeta
            ? Object.freeze({ ...damageMeta, baseId: baseModelId })
            : undefined;
          return Object.freeze({
            baseModelId,
            variantId: variant.id,
            modelId,
            source,
            ...(damageState ? { damageState } : {}),
          });
        }),
      ),
  };
};

const createSourceCharge = () => {
  const budget = new WorkspaceSourceBudget(DEFAULT_WORKSPACE_LIMITS);
  return (file: string, text: string) => {
    budget.charge(text);
    if (budget.exceeded)
      throw new SourceFailureError(budget.violations.map((rule) => ({ ...rule, file })));
  };
};

export const emitModelVariants = (
  plans: ReadonlyMap<string, VariantPlan>,
  retained: readonly { readonly path: string; readonly source: string }[],
  retainedEntries: number,
): ReadonlyMap<string, readonly ElaboratedVariantSource[]> => {
  const limits = DEFAULT_WORKSPACE_LIMITS;
  let entries = retainedEntries;
  let files = retained.length;
  for (const [file, plan] of plans) {
    entries += plan.count;
    files += plan.count;
    if (entries > limits.maxEntries || files > limits.maxFiles) {
      const rule = workspaceBudgetRule(entries > limits.maxEntries ? 'entries' : 'files', limits);
      throw new SourceFailureError([{ ...rule, file }]);
    }
  }
  const charge = createSourceCharge();
  for (const file of retained) charge(file.path, file.source);
  const emitted = new Map<string, readonly ElaboratedVariantSource[]>();
  for (const [path, plan] of plans)
    emitted.set(
      path,
      plan.emit((text) => charge(path, text)),
    );
  return emitted;
};

export const elaborateModelVariants = (
  source: string,
  path = 'main.ashfox',
): readonly ElaboratedVariantSource[] => {
  const plan = planModelVariants(source, path);
  if (!plan) return Object.freeze([]);
  // Standalone callers seal each variant separately. Bound the retained text here
  // and count entries and files only when assembling a shared workspace.
  const charge = createSourceCharge();
  return plan.emit((text) => charge(path, text));
};
