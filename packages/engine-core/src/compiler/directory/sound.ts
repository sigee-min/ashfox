import {
  applySoundDefaults,
  compileSoundRecipe,
  parseSoundUnit,
  resolveCrossModuleSoundDesigns,
  resolveParamValue,
  soundRecipeBudget,
  SOUND_ID_MAX_LENGTH,
  SoundError,
  type SoundBudget,
  type SoundImportDecl,
  type SoundNamedDecl,
  type SoundProduct,
  type SoundSourceUnit,
} from '@ashfox/audio-core';
import type { DirectoryFile } from '../../project/directory/contract';
import { isVirtualLibrarySpecifier, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { countNonEmptySourceLines } from '../sourceLines';

const relativePath = (owner: string, target: string): string => {
  if (isVirtualLibrarySpecifier(target)) return virtualLibraryLogicalPath(target);
  if (!target.startsWith('./') && !target.startsWith('../')) {
    throw new Error(`${owner}: sound.invalid-import: Sound imports must be relative .ashfox paths`);
  }
  if (!target.endsWith('.ashfox') || /[\\\x00-\x1f]/u.test(target)) {
    throw new Error(`${owner}: sound.invalid-import: Invalid sound import "${target}"`);
  }
  const parts = owner.split('/').slice(0, -1);
  for (const segment of target.split('/')) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) throw new Error(`${owner}: sound.invalid-import: Import escapes root`);
      parts.pop();
    } else if (!segment) throw new Error(`${owner}: sound.invalid-import: Empty path segment`);
    else parts.push(segment);
  }
  return parts.join('/');
};

interface SoundGraphState {
  readonly files: Pick<ReadonlyMap<string, DirectoryFile>, 'get'>;
  readonly entryPath: string;
  readonly units: Map<string, SoundSourceUnit>;
  readonly resolvedDesigns: Map<
    string,
    Readonly<
      Record<
        string,
        Readonly<
          Record<string, { readonly value: number | string | boolean; readonly unit?: string }>
        >
      >
    >
  >;
  readonly visiting: Set<string>;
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
  if (state.visiting.has(filePath)) throw new Error(`${filePath}: sound.cycle: Import cycle`);
  if (state.units.has(filePath)) return;
  if (state.visiting.size >= 32) {
    throw new Error(`${filePath}: sound.depth: Import depth exceeds 32`);
  }
  const file = state.files.get(filePath);
  if (!file) throw new Error(`${filePath}: sound.missing: Missing sound source`);
  state.visiting.add(filePath);
  const unit = parseSoundUnit(file.source, filePath);
  if (filePath !== state.entryPath && unit.kind !== 'module') {
    throw new Error(`${filePath}: sound.expected-module: Import must refer to a sound module`);
  }
  for (const dep of unit.imports) visitSoundUnit(state, relativePath(filePath, dep.path));
  state.units.set(filePath, unit);
  state.visiting.delete(filePath);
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

interface ResolvedSoundDecl {
  readonly owner: string;
  readonly scopeKey: string;
  readonly id: string;
  readonly alias?: string;
  readonly value: Readonly<Record<string, unknown>>;
  readonly params: SoundSourceUnit['params'];
}

const resolveNamedDecl = (
  state: SoundGraphState,
  ownerPath: string,
  { name: refName, path: refPath }: { readonly name: string; readonly path: string },
  declKind: 'voice' | 'sequence',
  ownerParams: SoundSourceUnit['params'],
  ownerScopeKey = 'local',
  ownerAlias?: string,
): ResolvedSoundDecl => {
  const unit = state.units.get(ownerPath)!;
  if (!refName.includes('.')) {
    const list = declKind === 'voice' ? unit.voices : unit.sequences;
    const hit = list.find((d) => d.id === refName);
    if (!hit) {
      throw new Error(`${ownerPath}: sound.unknown-${declKind}: Unknown ${declKind} "${refName}"`);
    }
    state.usedDecls.add(`${ownerPath}\u0000${declKind}\u0000${hit.id}`);
    return {
      owner: ownerPath,
      scopeKey: ownerScopeKey,
      id: hit.id,
      ...(ownerAlias ? { alias: ownerAlias } : {}),
      value: hit.value,
      params: ownerParams,
    };
  }
  const [alias, id, extra] = refName.split('.', 3);
  if (extra !== undefined) {
    unit.report(new SoundError(refPath, `Expected a local name or alias.name, got "${refName}"`));
  }
  const imp = unit.imports.find((i) => i.alias === alias);
  if (!imp || !id) {
    throw new Error(`${ownerPath}: sound.unknown-import: Unknown import ref "${refName}"`);
  }
  markImportUsed(state, ownerPath, alias!);
  const targetPath = relativePath(ownerPath, imp.path);
  const target = state.units.get(targetPath)!;
  const list = declKind === 'voice' ? target.voices : target.sequences;
  const hit = list.find((d) => d.id === id && d.exported);
  if (!hit) {
    throw new Error(
      `${ownerPath}: sound.unknown-${declKind}: Unknown exported ${declKind} "${refName}"`,
    );
  }
  state.usedDecls.add(`${targetPath}\u0000${declKind}\u0000${hit.id}`);
  const nextScope = ownerScopeKey === 'local' ? alias! : `${ownerScopeKey}.${alias!}`;
  const nextAlias = ownerAlias ? `${ownerAlias}_${alias!}` : alias!;
  return {
    owner: targetPath,
    scopeKey: nextScope,
    id: hit.id,
    alias: nextAlias,
    value: hit.value,
    params: mergeImportParams(ownerPath, imp, target),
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
  ownerPath: string,
  rawRef: unknown,
  refPath: string,
  ownerParams: SoundSourceUnit['params'],
  ownerScopeKey = 'local',
  ownerAlias?: string,
): string => {
  const decl = resolveNamedDecl(
    state,
    ownerPath,
    { name: isRefValue(rawRef) ? rawRef.$ref : String(rawRef), path: refPath },
    'voice',
    ownerParams,
    ownerScopeKey,
    ownerAlias,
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
  if (resolved.duck && typeof resolved.duck === 'object' && !Array.isArray(resolved.duck)) {
    const duck = { ...(resolved.duck as Record<string, unknown>) };
    duck.by = resolveVoiceRef(
      state,
      decl.owner,
      duck.by,
      `voice.${decl.id}.duck.by`,
      decl.params,
      decl.scopeKey,
      decl.alias,
    );
    resolved.duck = duck;
  }
  Object.assign(placeholder, resolved, { id: assignedId });
  return assignedId;
};

const resolveSequenceSteps = (
  state: SoundGraphState,
  ownerPath: string,
  seqVal: Record<string, unknown>,
  ownerParams: SoundSourceUnit['params'],
  sourceId: string,
): Record<string, unknown> => {
  const designResolvedSeq = resolveDesignRefsInSound(state, ownerPath, seqVal);
  const resolvedSeq = resolveParamValue(designResolvedSeq, ownerParams, (msg) => {
    throw new Error(`${ownerPath}: ${msg}`);
  }) as Record<string, unknown>;
  if (!Array.isArray(resolvedSeq.steps)) return resolvedSeq;
  const steps = resolvedSeq.steps.map((rawStep, index) => {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
    const step = { ...(rawStep as Record<string, unknown>) };
    step.voice = resolveVoiceRef(
      state,
      ownerPath,
      step.voice,
      `sequence.${sourceId}.steps[${index}].voice`,
      ownerParams,
    );
    return step;
  });
  return { ...resolvedSeq, steps };
};

const resolveDesignRefsInSound = (
  state: SoundGraphState,
  ownerPath: string,
  val: unknown,
): unknown => {
  if (typeof val === 'string') {
    const parts = val.split('.');
    if (parts.length !== 3) return val;
    const [alias, designName, field] = parts as [string, string, string];
    const unit = state.units.get(ownerPath);
    const imp = unit?.imports.find((i) => i.alias === alias);
    if (!imp) return val;
    const targetPath = relativePath(ownerPath, imp.path);
    const target = state.units.get(targetPath);
    const entry =
      state.resolvedDesigns.get(targetPath)?.[designName]?.[field] ??
      target?.designs?.[designName]?.[field];
    if (!entry) return val;
    markImportUsed(state, ownerPath, alias);
    return entry.value;
  }
  if (Array.isArray(val))
    return val.map((item) => resolveDesignRefsInSound(state, ownerPath, item));
  if (val && typeof val === 'object') {
    if (isRefValue(val)) return val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = resolveDesignRefsInSound(state, ownerPath, v);
    }
    return out;
  }
  return val;
};

const resolveRecipeGraph = (state: SoundGraphState): Record<string, unknown> => {
  const root = state.units.get(state.entryPath)!;
  const sequences = root.sequences.map((seq) => {
    state.usedDecls.add(`${state.entryPath}\u0000sequence\u0000${seq.id}`);
    const ref = seq.value.$seq;
    if (typeof ref !== 'string') {
      return resolveSequenceSteps(
        state,
        state.entryPath,
        { ...seq.value, id: seq.id },
        root.params,
        seq.id,
      );
    }
    const decl = resolveNamedDecl(
      state,
      state.entryPath,
      { name: ref, path: `sequence.${seq.id}` },
      'sequence',
      root.params,
    );
    return resolveSequenceSteps(
      state,
      decl.owner,
      { ...decl.value, id: seq.id },
      decl.params,
      decl.id,
    );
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

export const prepareDirectorySound = (
  files: SoundGraphState['files'],
  entryPath: string,
): {
  readonly unit: SoundSourceUnit;
  readonly resolvedRecipe: Readonly<Record<string, unknown>>;
  readonly budget: SoundBudget;
  readonly soundPaths: readonly string[];
} => {
  const state: SoundGraphState = {
    files,
    entryPath,
    units: new Map(),
    resolvedDesigns: new Map(),
    visiting: new Set(),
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
    (file, _offset, msg): never => {
      throw new Error(`${file}: ${msg}`);
    },
  );
  for (const [k, v] of resolvedDesigns) state.resolvedDesigns.set(k, v);
  const root = state.units.get(entryPath)!;
  if (root.kind !== 'sound') throw new Error(`${entryPath}: Expected sound entry`);
  const resolvedRecipe = resolveRecipeGraph(state);
  checkSoundHygiene(state);
  const budget = soundRecipeBudget(resolvedRecipe);
  return {
    unit: root,
    resolvedRecipe,
    budget,
    soundPaths: [...state.units.keys()],
  };
};

export const compilePreparedSound = (
  prepared: ReturnType<typeof prepareDirectorySound>,
  entryPath: string,
): CompiledDirectorySound => ({
  unit: prepared.unit,
  budget: prepared.budget,
  sounds: compileSoundRecipe(prepared.resolvedRecipe, entryPath),
  soundPaths: prepared.soundPaths,
});
