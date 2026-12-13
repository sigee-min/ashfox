import {
  DEFAULT_WORKSPACE_LIMITS,
  WorkspaceSourceBudget,
  workspaceBudgetRule,
} from '../../workspace/limits';
import { SourceFailureError } from '../../source/failure';
import { modelSchemas } from '../syntax/modelSchema';
import type { DamageStateKind, ModelDamageStateMeta } from '../../../model/hitzone';
import { lexProgramSource, type ProgramToken } from '../syntax/lex';
import { expandStaticForTokens } from '../syntax/staticFor';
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
  readonly damageMeta?: Omit<ModelDamageStateMeta, 'baseId'>;
}

const findMatchingBrace = (tokens: readonly ProgramToken[], openIdx: number): number | null => {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const val = tokens[i]!.value;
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
    const val = tokens[semi]!.value;
    if (val === '(') pDepth += 1;
    else if (val === ')') pDepth = Math.max(0, pDepth - 1);
    else if (val === '[') bDepth += 1;
    else if (val === ']') bDepth = Math.max(0, bDepth - 1);
    else if (val === ';' && pDepth === 0 && bDepth === 0) return semi;
  }
  return closeIdx;
};

const extractVariantDamageMeta = (
  raw: ReadonlyMap<string, readonly ProgramToken[]>,
): Omit<ModelDamageStateMeta, 'baseId'> | undefined => {
  const stateTok = raw.get('state')?.[0];
  const vfxTok = raw.get('break_vfx')?.[0];
  const sfxTok = raw.get('break_sound')?.[0];
  if (!stateTok && !vfxTok && !sfxTok) return undefined;
  const state: DamageStateKind =
    modelSchemas.variant.fields.state.type.values.find((v) => v === stateTok?.value) ?? 'intact';
  return Object.freeze({
    state,
    ...(vfxTok?.kind === 'string' ? { breakVfx: vfxTok.value } : {}),
    ...(sfxTok?.kind === 'string' ? { breakSound: sfxTok.value } : {}),
  });
};

const readVariantBindings = (
  tokens: readonly ProgramToken[],
  openIdx: number,
  closeIdx: number,
): {
  readonly bindings: ReadonlyMap<string, readonly ProgramToken[]>;
  readonly damageMeta?: Omit<ModelDamageStateMeta, 'baseId'>;
} => {
  const raw = new Map<string, readonly ProgramToken[]>();
  const bindings = new Map<string, readonly ProgramToken[]>();
  let i = openIdx + 1;
  while (i < closeIdx) {
    const key = tokens[i];
    if (key?.kind === 'identifier' && tokens[i + 1]?.value === '=') {
      const semi = findBindingSemi(tokens, i + 2, closeIdx);
      const val = tokens.slice(i + 2, semi);
      raw.set(key.value, val);
      if (!Object.hasOwn(modelSchemas.variant.fields, key.value)) bindings.set(key.value, val);
      i = semi + 1;
      continue;
    }
    i += 1;
  }
  return { bindings, damageMeta: extractVariantDamageMeta(raw) };
};

const findModelHeader = (
  tokens: readonly ProgramToken[],
): { readonly modelNameIndex: number; readonly modelBodyStart: number } | null => {
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i]!.kind === 'identifier' && tokens[i]!.value === 'model') {
      const nameTok = tokens[i + 1];
      if (nameTok?.kind === 'identifier' && tokens[i + 2]?.value === '{') {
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
  tokens[index + 2]?.value === '{';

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
      const parsed = readVariantBindings(tokens, i + 2, closeIdx);
      variants.push({
        id: tokens[i + 1]!.value,
        bindings: parsed.bindings,
        ...(parsed.damageMeta ? { damageMeta: parsed.damageMeta } : {}),
      });
      i = closeIdx + 1;
      continue;
    }
    const val = tokens[i]!.value;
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
      if (NEWLINE_AFTER.has(prev.value)) separator = '\n';
      else if (!NO_SPACE_BEFORE.has(tok.value) && !NO_SPACE_AFTER.has(prev.value)) separator = ' ';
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
    const next = stepParenBracket(tokens[i]!.value, pDepth, bDepth);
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
  return prev?.value !== '.' && next?.value !== '=' && next?.value !== ':';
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
    baseTokens[i + 1]?.value === '=' &&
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
    depth += tok.value === '{' ? 1 : tok.value === '}' ? -1 : 0;
    inImport = inImport || tok.value === 'import';
    if (inImport) {
      if (tok.value === ';') inImport = false;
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
  if (!extracted || extracted.variants.length === 0) return undefined;
  const baseModelId = parsed.unit.id;
  return {
    count: extracted.variants.length,
    emit: (charge) =>
      Object.freeze(
        extracted.variants.map((variant) => {
          const modelId = modelVariantId(baseModelId, variant.id);
          const source = substituteForVariant(
            extracted.baseTokens,
            extracted.modelNameIndex,
            modelId,
            variant.bindings,
            charge,
          );
          const damageState: ModelDamageStateMeta | undefined = variant.damageMeta
            ? Object.freeze({ ...variant.damageMeta, baseId: baseModelId })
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
