import { SourceInputError } from '../../project/source/failure';
import { sourceSpanFromLineTable } from '@ashfox/internal-contracts';
import {
  assetImportResolver,
  findUnusedImport,
  ImportDepth,
  recordImportUse,
  substituteDesignRefs,
  type DirectoryFileIndex,
} from './imports';
import { countNonEmptySourceLines, readUnit } from './units';
import { defaultPaths } from '../../project/stdlib/defaults';
import {
  applySoundDefaults,
  bindRoomResponse,
  bindVoiceBank,
  voiceBankReferences,
  checkSoundSequenceCount,
  localBanks,
  sharedBanks,
  type BankLookup,
  isSoundDecimal,
  parseSoundUnit,
  resolveCrossModuleSoundDesigns,
  resolveParamValue,
  prepareSoundRecipe,
  SOUND_ID_MAX_LENGTH,
  SoundError,
  SoundSyntaxError,
  type SoundImportDecl,
  type SoundNamedDecl,
  type SoundSourceUnit,
} from '@ashfox/audio-core';

const relativePath = assetImportResolver(
  'sound.invalid-import',
  SourceInputError,
  'existing sound module file',
  'sound.missing',
);

const indexSoundUnit = (unit: SoundSourceUnit) => ({
  banks: localBanks(unit.banks),
  imports: new Map(unit.imports.map((item) => [item.alias, item])),
  voice: new Map(unit.voices.map((item) => [item.id, item])),
  sequence: new Map(unit.sequences.map((item) => [item.id, item])),
});

export interface SoundModuleCache {
  readonly soundUnits: Map<string, SoundSourceUnit>;
  readonly soundIndexes: Map<string, ReturnType<typeof indexSoundUnit>>;
  readonly defaultBanks: Map<string, BankLookup>;
}

interface SoundGraphState {
  readonly indexes: Map<string, ReturnType<typeof indexSoundUnit>>;
  readonly scopes: Map<string, SoundScope>;
  readonly files: DirectoryFileIndex;
  readonly entryPath: string;
  readonly parsed: Map<string, SoundSourceUnit> | undefined;
  readonly units: Map<string, SoundSourceUnit>;
  resolvedDesigns: ReturnType<typeof resolveCrossModuleSoundDesigns>;
  readonly depth: ImportDepth;
  readonly usedImports: Map<string, Set<string>>;
  readonly usedDecls: Set<string>;
  readonly collectedVoices: Map<string, Record<string, unknown>>;
  readonly usedVoiceIds: Set<string>;
  shared?: BankLookup;
}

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
    if (!state.indexes.has(filePath)) state.indexes.set(filePath, indexSoundUnit(unit));
    // A bank any declared voice names keeps its import, whether or not this entry plays it.
    for (const { value, ambience } of unit.voices) {
      const names = voiceBankReferences(value)?.names ?? [];
      for (const name of [ambience, ...names])
        if (typeof name === 'string' && name.includes('.'))
          recordImportUse(state.usedImports, filePath, name.split('.')[0]!);
    }
  });
};

/** A bare name reads its own file and then the defaults; `alias.name` reads that import. */
const bankLookup =
  (state: SoundGraphState, owner: string): BankLookup =>
  (kind, name) => {
    const [alias, id, extra] = name.split('.', 3);
    if (extra !== undefined) return undefined;
    if (id === undefined) {
      const own = state.indexes.get(owner)!.banks(kind, name);
      if (!own && !state.shared)
        throw new Error('Missing default capability sound requested by ' + owner + ' for ' + name);
      return own ?? state.shared?.(kind, name);
    }
    const imp = state.indexes.get(owner)!.imports.get(alias!);
    if (!imp) throw new Error(`${owner}: sound.unknown-import: Unknown import ref "${name}"`);
    recordImportUse(state.usedImports, owner, imp.alias);
    const target = state.indexes.get(relativePath(owner, imp, state.files))!;
    return target.banks(kind, id);
  };

/** The scoring and bank exports selected by this workspace. */
const visitDefaultBanks = (state: SoundGraphState, cache?: SoundModuleCache): void => {
  const paths = defaultPaths(state.files.packages ?? [], 'sound', state.entryPath);
  if (!paths.length) return;
  for (const path of paths) visitSoundUnit(state, path);
  const key = JSON.stringify(paths.map((path) => [path, state.files.get(path)?.source]));
  state.shared = cache?.defaultBanks.get(key);
  if (!state.shared) {
    state.shared = sharedBanks(
      paths.map((file) => ({ file, banks: state.units.get(file)!.banks })),
    );
    cache?.defaultBanks.set(key, state.shared);
  }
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
  recordImportUse(state.usedImports, ownerPath, imp.alias);
  const targetPath = relativePath(ownerPath, imp.path, state.files);
  const hit = state.indexes.get(targetPath)![declKind].get(id);
  if (!hit?.exported) {
    throw new Error(
      `${ownerPath}: sound.unknown-${declKind}: Unknown exported ${declKind} "${refName}"`,
    );
  }
  state.usedDecls.add(`${targetPath}\u0000${declKind}\u0000${hit.id}`);
  return { ...importScope(state, scope, imp, targetPath), id: hit.id, value: hit.value };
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
  const resolved = bindVoiceBank(
    resolveParamValue(designResolvedVoice, decl.params, (msg) => {
      throw new Error(`${decl.owner}: ${msg}`);
    }) as Record<string, unknown>,
    bankLookup(state, decl.owner),
  );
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
  input?: { name: string; voice: string },
): Record<string, unknown> => {
  const { owner: ownerPath, params: ownerParams, id: sourceId } = decl;
  const designResolvedSeq = resolveDesignRefsInSound(state, ownerPath, decl.value);
  const resolvedSeq = resolveParamValue(designResolvedSeq, ownerParams, (msg) => {
    throw new Error(`${ownerPath}: ${msg}`);
  }) as Record<string, unknown>;
  if (!Array.isArray(resolvedSeq.steps)) return resolvedSeq;
  let supplied = false;
  const steps = resolvedSeq.steps.map((rawStep, index) => {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
    const step = { ...(rawStep as Record<string, unknown>) };
    if (input && step.voice === input.name) {
      supplied = true;
      return { ...step, voice: input.voice };
    }
    step.voice = resolveVoiceRef(
      state,
      decl,
      step.voice,
      `sequence.${sourceId}.steps[${index}].voice`,
    );
    return step;
  });
  if (input && !supplied) throw new Error(ownerPath + ': unused ambience input ' + input.name);
  return { ...resolvedSeq, steps };
};

const resolveDesignRefsInSound = (
  state: SoundGraphState,
  ownerPath: string,
  val: unknown,
): unknown =>
  substituteDesignRefs(
    val,
    (alias, designName, field) => {
      const imp = state.indexes.get(ownerPath)?.imports.get(alias);
      if (!imp) return undefined;
      const targetPath = relativePath(ownerPath, imp.path, state.files);
      const entry =
        state.resolvedDesigns.get(targetPath)?.[designName]?.[field] ??
        state.units.get(targetPath)?.designs?.[designName]?.[field];
      if (!entry) return undefined;
      recordImportUse(state.usedImports, ownerPath, alias);
      return entry.value;
    },
    { isLeafObject: (v) => isRefValue(v) || isSoundDecimal(v) },
  );

interface LayerProgram {
  readonly voice: string;
  readonly loop: boolean;
}

// Shared banks retain their declaration identity. Resolve nested voices there, never at the use site.
const definingScope = (state: SoundGraphState, program: object): SoundScope => {
  for (const [owner, unit] of state.units)
    if (unit.banks.some((bank) => bank.value === program))
      return { owner, scopeKey: '', alias: null, params: unit.params };
  throw new Error('Missing ambience declaration');
};

const resolveLayerProgram = (state: SoundGraphState, scope: SoundScope, layer: LayerProgram) => {
  const { owner } = scope;
  const name = state.indexes.get(owner)!.voice.get(layer.voice)?.ambience;
  const program = name && bankLookup(state, owner)('ambience', name);
  if (!program || (program.body.playback !== undefined) !== layer.loop)
    throw new Error(owner + ': missing or incompatible ambience program for ' + layer.voice);
  const imp = name.includes('.') && state.indexes.get(owner)!.imports.get(name.split('.')[0]!);
  const programScope = imp
    ? importScope(state, scope, imp, relativePath(owner, imp, state.files))
    : definingScope(state, program);
  const decl = { ...programScope, id: name, value: program.sequence };
  const voice = resolveVoiceRef(state, scope, layer.voice, name);
  const sequence = resolveSequenceSteps(state, decl, {
    name: program.input,
    voice,
  });
  // A preset can rename or reuse this voice without changing its noise stream.
  const seed = state.units.get(owner)!.voices.findIndex((v) => v.id === layer.voice) + 1;
  const base = (seed % 900) + 17;
  return {
    owner: programScope,
    body: {
      ...program.body,
      seed,
      variants: [
        { id: 'base', seed: base },
        { id: 'alternate', seed: base + 1 },
      ],
    },
    sequences: [{ ...sequence, id: 'main' }],
  };
};

const resolveRecipeGraph = (state: SoundGraphState, layer?: LayerProgram, seed?: number) => {
  const root = state.units.get(state.entryPath)!;
  const scope: SoundScope = {
    owner: state.entryPath,
    scopeKey: '',
    alias: null,
    params: root.params,
  };
  const { owner, body, sequences } = layer
    ? resolveLayerProgram(state, scope, layer)
    : { owner: scope, body: root.body, sequences: resolveSequences(state, root, scope) };
  return finishRecipe(state, layer?.voice ?? root.id, body, sequences, owner, seed);
};

const resolveSequences = (state: SoundGraphState, root: SoundSourceUnit, scope: SoundScope) => {
  const resolved = new Map<string, Record<string, unknown>>();
  return root.sequences.map((seq) => {
    state.usedDecls.add(`${state.entryPath}\u0000sequence\u0000${seq.id}`);
    const ref = seq.value.$seq;
    if (typeof ref !== 'string') {
      const local = resolveSequenceSteps(state, { ...scope, id: seq.id, value: seq.value });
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
};

const finishRecipe = (
  state: SoundGraphState,
  id: string,
  body: SoundSourceUnit['body'],
  sequences: readonly Record<string, unknown>[],
  { owner, params }: SoundScope,
  seed?: number,
) => {
  const resolvedBody = resolveDesignRefsInSound(state, owner, body) as Record<string, unknown>;
  const fail = (msg: string): never => {
    throw new Error(`${owner}: ${msg}`);
  };
  const profile = resolveParamValue(resolvedBody.profile, params, fail);
  const scoring =
    typeof profile === 'string'
      ? (bankLookup(state, owner)('scoring', profile) ??
        fail(`sound.unknown-scoring: Unknown scoring bank "${profile}"`))
      : undefined;
  return applySoundDefaults(
    {
      ...resolvedBody,
      ...(resolvedBody.space
        ? { space: bindRoomResponse(resolvedBody.space, bankLookup(state, state.entryPath)) }
        : {}),
      ...(scoring && { scoring }),
      id,
      voices: [...state.collectedVoices.values()],
      sequences,
    },
    params,
    fail,
    seed,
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

const checkSoundHygiene = (state: SoundGraphState): void => {
  const dead = findUnusedImport(state.units, state.usedImports);
  if (dead) {
    throw new Error(`${dead.path}: sound.unused-import: Unused import "${dead.alias}"`);
  }
  for (const [filePath, unit] of state.units) {
    const isRoot = unit.kind === 'sound';
    checkNamedUsage(state.usedDecls, filePath, 'voice', isRoot, unit.voices);
    checkNamedUsage(state.usedDecls, filePath, 'sequence', isRoot, unit.sequences);
  }
  const rootUnit = state.units.get(state.entryPath)!;
  const declCount = rootUnit.voices.length + rootUnit.sequences.length;
  if (rootUnit.kind === 'module' || rootUnit.imports.length > 0 || declCount < 4) return;
  const nonEmptyLines = countNonEmptySourceLines(state.files.get(state.entryPath)!.source);
  if (nonEmptyLines > 140) {
    throw new Error(
      `${state.entryPath}: sound.monolithic-entry: Sound entry mixes ${declCount} inline voices/seqs across ${nonEmptyLines} non-empty lines with no imports. Extract reusable voices/seqs into a module.`,
    );
  }
};

export const prepareDirectorySound = (
  files: SoundGraphState['files'],
  entryPath: string,
  cache?: SoundModuleCache,
  layer?: LayerProgram,
  seed?: number,
) => {
  const state: SoundGraphState = {
    files,
    parsed: cache?.soundUnits,
    entryPath,
    units: new Map(),
    indexes: cache?.soundIndexes ?? new Map(),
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
  visitDefaultBanks(state, cache);
  state.resolvedDesigns = resolveCrossModuleSoundDesigns(
    state.units,
    (file, dep) => relativePath(file, dep, files),
    (owner, alias) => recordImportUse(state.usedImports, owner, alias),
    (file, offset, msg): never => {
      throw new SoundSyntaxError(
        file,
        sourceSpanFromLineTable(files.get(file)!.source, offset, offset),
        msg,
      );
    },
  );
  const root = state.units.get(entryPath)!;
  if (root.kind !== (layer ? 'module' : 'sound'))
    throw new Error(`${entryPath}: Expected sound entry`);
  const input = resolveRecipeGraph(state, layer, seed);
  checkSoundHygiene(state);
  let recipe;
  try {
    recipe = prepareSoundRecipe(input.raw);
  } catch (error) {
    if (root.body.sfx && error instanceof SoundError) return root.report(error);
    throw error;
  }
  const resolvedRecipe = input.forWorker();
  return {
    unit: root,
    recipe,
    resolvedRecipe,
    budget: recipe.budget,
    soundPaths: [...state.units.keys()],
  };
};

export const compilePreparedSound = (
  prepared: Pick<ReturnType<typeof prepareDirectorySound>, 'unit' | 'recipe' | 'soundPaths'>,
  entryPath: string,
) => ({
  unit: prepared.unit,
  budget: prepared.recipe.budget,
  sounds: prepared.recipe.compile(entryPath),
  soundPaths: prepared.soundPaths,
});
