import { SourceInputError } from '../../project/source/failure';
import { assetImportResolver, ImportDepth, type DirectoryFileIndex } from './imports';
import { sourceSpanFromLineTable } from '@ashfox/internal-contracts';
import { readUnit } from './workspace';
import {
  applySoundDefaults,
  checkSoundSequenceCount,
  isSoundDecimal,
  parseSoundUnit,
  resolveCrossModuleSoundDesigns,
  resolveParamValue,
  prepareSoundRecipe,
  type PreparedSoundRecipe,
  SOUND_ID_MAX_LENGTH,
  SoundError,
  SoundSyntaxError,
  type SoundBudget,
  type SoundImportDecl,
  type SoundNamedDecl,
  type SoundProduct,
  type SoundSourceUnit,
} from '@ashfox/audio-core';
import { countNonEmptySourceLines } from '../sourceLines';

const relativePath = assetImportResolver(
  'sound.invalid-import',
  SourceInputError,
  'existing sound module file',
  'sound.missing',
);

const indexSoundUnit = (unit: SoundSourceUnit) => ({
  imports: new Map(unit.imports.map((item) => [item.alias, item])),
  voice: new Map(unit.voices.map((item) => [item.id, item])),
  sequence: new Map(unit.sequences.map((item) => [item.id, item])),
});

interface SoundGraphState {
  readonly indexes: Map<string, ReturnType<typeof indexSoundUnit>>;
  readonly scopes: Map<string, SoundScope>;
  readonly files: DirectoryFileIndex;
  readonly entryPath: string;
  readonly parsed: Map<string, SoundSourceUnit> | undefined;
  readonly units: Map<string, SoundSourceUnit>;
  readonly resolvedDesigns: Map<
    string,
    Readonly<
      Record<
        string,
        Readonly<
          Record<
            string,
            {
              readonly value: number | string | boolean;
              readonly unit?: string;
            }
          >
        >
      >
    >
  >;
  readonly depth: ImportDepth;
  readonly usedImports: Map<string, Set<string>>;
  readonly usedDecls: Set<string>;
  readonly collectedVoices: Map<string, Record<string, unknown>>;
  readonly usedVoiceIds: Set<string>;
}

const markImportUsed = (state: SoundGraphState, owner: string, alias: string): void => {
  const set = state.usedImports.get(owner) ?? new Set<string>();
  set.add(alias);
  state.usedImports.set(owner, set);
};

const visitSoundUnit = (state: SoundGraphState, filePath: string): void => {
  state.depth.visit(filePath, () => {
    const file = state.files.get(filePath);
    if (!file) throw new Error(`${filePath}: sound.missing: Missing sound source`);
    const unit = readUnit(state.parsed, parseSoundUnit, file.source, filePath);
    if (filePath === state.entryPath && unit.kind === 'sound') checkSoundSequenceCount(unit);
    if (filePath !== state.entryPath && unit.kind !== 'module') {
      throw new Error(`${filePath}: sound.expected-module: Import must refer to a sound module`);
    }
    for (const dep of unit.imports) visitSoundUnit(state, relativePath(filePath, dep, state.files));
    state.units.set(filePath, unit);
    state.indexes.set(filePath, indexSoundUnit(unit));
  });
};

const isRefValue = (v: unknown): v is { readonly $ref: string } =>
  Boolean(
    v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as { $ref?: unknown }).$ref === 'string',
  );

const mergeImportParams = (
  ownerPath: string,
  imp: SoundImportDecl,
  target: SoundSourceUnit,
): SoundSourceUnit['params'] => {
  if (!imp.params) return target.params;
  for (const key of Object.keys(imp.params)) {
    if (!Object.hasOwn(target.params, key)) {
      throw new Error(
        `${ownerPath}: sound.unknown-param: Unknown parameter "${key}" on import "${imp.alias}"`,
      );
    }
  }
  return { ...target.params, ...imp.params };
};

interface SoundScope {
  readonly owner: string;
  readonly scopeKey: string;
  readonly alias: string | null;
  readonly params: SoundSourceUnit['params'];
}

interface ResolvedSoundDecl extends SoundScope {
  readonly id: string;
  readonly value: Readonly<Record<string, unknown>>;
}

const importScope = (
  state: SoundGraphState,
  scope: SoundScope,
  imp: SoundImportDecl,
  targetPath: string,
): SoundScope => {
  const { alias } = imp;
  const scopeKey = scope.scopeKey ? `${scope.scopeKey}.${alias}` : alias;
  const cached = state.scopes.get(scopeKey);
  if (cached) return cached;
  const child = {
    owner: targetPath,
    scopeKey,
    alias: scope.alias ? `${scope.alias}_${alias}` : alias,
    params: mergeImportParams(scope.owner, imp, state.units.get(targetPath)!),
  };
  state.scopes.set(scopeKey, child);
  return child;
};

const resolveNamedDecl = (
  state: SoundGraphState,
  scope: SoundScope,
  { name: refName, path: refPath }: { readonly name: string; readonly path: string },
  declKind: 'voice' | 'sequence',
): ResolvedSoundDecl => {
  const { owner: ownerPath } = scope;
  const index = state.indexes.get(ownerPath)!;
  if (!refName.includes('.')) {
    const hit = index[declKind].get(refName);
    if (!hit) {
      throw new Error(`${ownerPath}: sound.unknown-${declKind}: Unknown ${declKind} "${refName}"`);
    }
    state.usedDecls.add(`${ownerPath}\u0000${declKind}\u0000${hit.id}`);
    return { ...scope, id: hit.id, value: hit.value };
  }
  const [alias, id, extra] = refName.split('.', 3);
  if (extra !== undefined) {
    state.units
      .get(ownerPath)!
      .report(new SoundError(refPath, `Expected a local name or alias.name, got "${refName}"`));
  }
  const imp = index.imports.get(alias!);
  if (!imp || !id) {
    throw new Error(`${ownerPath}: sound.unknown-import: Unknown import ref "${refName}"`);
  }
  markImportUsed(state, ownerPath, imp.alias);
  const targetPath = relativePath(ownerPath, imp.path);
  const hit = state.indexes.get(targetPath)![declKind].get(id);
  if (!hit?.exported) {
    throw new Error(
      `${ownerPath}: sound.unknown-${declKind}: Unknown exported ${declKind} "${refName}"`,
    );
  }
  state.usedDecls.add(`${targetPath}\u0000${declKind}\u0000${hit.id}`);
  return {
    ...importScope(state, scope, imp, targetPath),
    id: hit.id,
    value: hit.value,
  };
};

const allocateVoiceId = (state: SoundGraphState, decl: ResolvedSoundDecl): string => {
  const used = state.usedVoiceIds;
  let candidate = decl.id;
  if (used.has(candidate)) {
    const qualifier = (decl.alias ?? state.units.get(decl.owner)!.id).toLowerCase();
    const prefix = qualifier.startsWith('_') ? `v${qualifier}` : qualifier;
    const base = `${prefix}_${decl.id}`.slice(0, SOUND_ID_MAX_LENGTH);
    candidate = base;
    for (let ordinal = 2; used.has(candidate); ordinal++) {
      const suffix = `_${ordinal}`;
      candidate = base.slice(0, SOUND_ID_MAX_LENGTH - suffix.length) + suffix;
    }
  }
  used.add(candidate);
  return candidate;
};

const resolveVoiceRef = (
  state: SoundGraphState,
  scope: SoundScope,
  rawRef: unknown,
  refPath: string,
): string => {
  const decl = resolveNamedDecl(
    state,
    scope,
    { name: isRefValue(rawRef) ? rawRef.$ref : String(rawRef), path: refPath },
    'voice',
  );
  const cacheKey = `${decl.owner}\u0000${decl.scopeKey}\u0000${decl.id}`;
  const cached = state.collectedVoices.get(cacheKey);
  if (cached) return String(cached.id);

  const assignedId = allocateVoiceId(state, decl);
  const placeholder: Record<string, unknown> = { id: assignedId };
  state.collectedVoices.set(cacheKey, placeholder);

  const designResolvedVoice = resolveDesignRefsInSound(state, decl.owner, decl.value);
  const resolved = resolveParamValue(designResolvedVoice, decl.params, (msg) => {
    throw new Error(`${decl.owner}: ${msg}`);
  }) as Record<string, unknown>;
  Object.assign(placeholder, resolved, { id: assignedId });
  if (resolved.duck && typeof resolved.duck === 'object' && !Array.isArray(resolved.duck)) {
    const duck = { ...(resolved.duck as Record<string, unknown>) };
    duck.by = resolveVoiceRef(state, decl, duck.by, `voice.${decl.id}.duck.by`);
    placeholder.duck = duck;
  }
  return assignedId;
};

const resolveSequenceSteps = (
  state: SoundGraphState,
  decl: ResolvedSoundDecl,
): Record<string, unknown> => {
  const { owner: ownerPath, params: ownerParams, id: sourceId } = decl;
  const designResolvedSeq = resolveDesignRefsInSound(state, ownerPath, decl.value);
  const resolvedSeq = resolveParamValue(designResolvedSeq, ownerParams, (msg) => {
    throw new Error(`${ownerPath}: ${msg}`);
  }) as Record<string, unknown>;
  if (!Array.isArray(resolvedSeq.steps)) return resolvedSeq;
  const steps = resolvedSeq.steps.map((rawStep, index) => {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
    const step = { ...(rawStep as Record<string, unknown>) };
    step.voice = resolveVoiceRef(
      state,
      decl,
      step.voice,
      `sequence.${sourceId}.steps[${index}].voice`,
    );
    return step;
  });
  return { ...resolvedSeq, steps };
};

const resolveDesignField = (state: SoundGraphState, ownerPath: string, val: string): unknown => {
  const parts = val.split('.');
  if (parts.length !== 3) return val;
  const [alias, designName, field] = parts as [string, string, string];
  const imp = state.indexes.get(ownerPath)?.imports.get(alias);
  if (!imp) return val;
  const targetPath = relativePath(ownerPath, imp.path);
  const target = state.units.get(targetPath);
  const entry =
    state.resolvedDesigns.get(targetPath)?.[designName]?.[field] ??
    target?.designs?.[designName]?.[field];
  if (!entry) return val;
  markImportUsed(state, ownerPath, alias);
  return entry.value;
};

const resolveDesignRefsInSound = (
  state: SoundGraphState,
  ownerPath: string,
  val: unknown,
): unknown => {
  if (typeof val === 'string') return resolveDesignField(state, ownerPath, val);
  if (Array.isArray(val))
    return val.map((item) => resolveDesignRefsInSound(state, ownerPath, item));
  if (val && typeof val === 'object') {
    if (isRefValue(val) || isSoundDecimal(val)) return val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = resolveDesignRefsInSound(state, ownerPath, v);
    }
    return out;
  }
  return val;
};

const resolveRecipeGraph = (state: SoundGraphState) => {
  const root = state.units.get(state.entryPath)!;
  const scope: SoundScope = {
    owner: state.entryPath,
    scopeKey: '',
    alias: null,
    params: root.params,
  };
  const resolved = new Map<string, Record<string, unknown>>();
  const sequences = root.sequences.map((seq) => {
    state.usedDecls.add(`${state.entryPath}\u0000sequence\u0000${seq.id}`);
    const ref = seq.value.$seq;
    if (typeof ref !== 'string') {
      const local = resolveSequenceSteps(state, {
        ...scope,
        id: seq.id,
        value: seq.value,
      });
      return { ...local, id: seq.id };
    }
    // Each reference is qualified by its import alias in this entry's scope.
    let sequence = resolved.get(ref);
    if (!sequence) {
      const decl = resolveNamedDecl(
        state,
        scope,
        { name: ref, path: `sequence.${seq.id}` },
        'sequence',
      );
      sequence = resolveSequenceSteps(state, decl);
      resolved.set(ref, sequence);
    }
    return { ...sequence, id: seq.id };
  });
  const resolvedBody = resolveDesignRefsInSound(state, state.entryPath, root.body) as Record<
    string,
    unknown
  >;
  return applySoundDefaults(
    {
      ...resolvedBody,
      id: root.id,
      voices: [...state.collectedVoices.values()],
      sequences,
    },
    root.params,
    (msg) => {
      throw new Error(`${state.entryPath}: ${msg}`);
    },
  );
};

const checkNamedUsage = (
  usedDecls: ReadonlySet<string>,
  filePath: string,
  declKind: 'voice' | 'sequence',
  isRoot: boolean,
  decls: readonly SoundNamedDecl[],
): void => {
  for (const decl of decls) {
    if (!isRoot && decl.exported) continue;
    if (!usedDecls.has(`${filePath}\u0000${declKind}\u0000${decl.id}`)) {
      throw new Error(`${filePath}: sound.unused-${declKind}: Unused ${declKind} "${decl.id}"`);
    }
  }
};

const checkUnitSoundHygiene = (
  state: SoundGraphState,
  filePath: string,
  unit: SoundSourceUnit,
): void => {
  const used = new Set(state.usedImports.get(filePath) ?? []);
  for (const alias of unit.hookAliases ?? []) used.add(alias);
  const deadImport = unit.imports.find((i) => !used.has(i.alias));
  if (deadImport) {
    throw new Error(`${filePath}: sound.unused-import: Unused import "${deadImport.alias}"`);
  }
  const isRoot = filePath === state.entryPath;
  checkNamedUsage(state.usedDecls, filePath, 'voice', isRoot, unit.voices);
  checkNamedUsage(state.usedDecls, filePath, 'sequence', isRoot, unit.sequences);
};

const checkSoundHygiene = (state: SoundGraphState): void => {
  for (const [filePath, unit] of state.units) checkUnitSoundHygiene(state, filePath, unit);
  const rootUnit = state.units.get(state.entryPath)!;
  const declCount = rootUnit.voices.length + rootUnit.sequences.length;
  if (rootUnit.imports.length > 0 || declCount < 4) return;
  const nonEmptyLines = countNonEmptySourceLines(state.files.get(state.entryPath)!.source);
  if (nonEmptyLines > 140) {
    throw new Error(
      `${state.entryPath}: sound.monolithic-entry: Sound entry mixes ${declCount} inline voices/seqs across ${nonEmptyLines} non-empty lines with no imports. Extract reusable voices/seqs into a module.`,
    );
  }
};

interface CompiledDirectorySound {
  readonly unit: SoundSourceUnit;
  readonly budget: SoundBudget;
  readonly sounds: readonly SoundProduct[];
  readonly soundPaths: readonly string[];
}

export const prepareSoundGraph = (
  parsed: SoundGraphState['parsed'],
  files: SoundGraphState['files'],
  entryPath: string,
): {
  readonly unit: SoundSourceUnit;
  readonly recipe: PreparedSoundRecipe;
  /** Serializable input for separate worker processes. */
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
  readonly budget: SoundBudget;
  readonly soundPaths: readonly string[];
} => {
  const state: SoundGraphState = {
    files,
    parsed,
    entryPath,
    units: new Map(),
    indexes: new Map(),
    scopes: new Map(),
    resolvedDesigns: new Map(),
    depth: new ImportDepth(
      (path) => new Error(`${path}: sound.cycle: Import cycle`),
      (path, limit) => new Error(`${path}: sound.depth: Import depth exceeds ${limit}`),
    ),
    usedImports: new Map(),
    usedDecls: new Set(),
    collectedVoices: new Map(),
    usedVoiceIds: new Set(),
  };
  visitSoundUnit(state, entryPath);
  const resolvedDesigns = resolveCrossModuleSoundDesigns(
    state.units,
    relativePath,
    (owner, alias) => markImportUsed(state, owner, alias),
    (file, offset, msg): never => {
      throw new SoundSyntaxError(
        file,
        sourceSpanFromLineTable(files.get(file)!.source, offset, offset),
        msg,
      );
    },
  );
  for (const [k, v] of resolvedDesigns) state.resolvedDesigns.set(k, v);
  const root = state.units.get(entryPath)!;
  if (root.kind !== 'sound') throw new Error(`${entryPath}: Expected sound entry`);
  const input = resolveRecipeGraph(state);
  checkSoundHygiene(state);
  const recipe = prepareSoundRecipe(input.raw);
  const resolvedRecipe = input.forWorker();
  return {
    unit: root,
    recipe,
    resolvedRecipe,
    budget: recipe.budget,
    soundPaths: [...state.units.keys()],
  };
};

export const prepareDirectorySound = prepareSoundGraph.bind(null, undefined);

export const compilePreparedSound = (
  prepared: Pick<ReturnType<typeof prepareDirectorySound>, 'unit' | 'recipe' | 'soundPaths'>,
  entryPath: string,
): CompiledDirectorySound => ({
  unit: prepared.unit,
  budget: prepared.recipe.budget,
  sounds: prepared.recipe.compile(entryPath),
  soundPaths: prepared.soundPaths,
});
