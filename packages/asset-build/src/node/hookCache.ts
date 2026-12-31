import {
  collectWorkspaceHookSchemas,
  HOOKS_DOCUMENT_SCHEMA_VERSION,
  hookSourceFailure,
  parseHooksSource,
  summarizeHookSchemas,
  type DirectoryFile,
  type HookCompiledValue,
  type HooksDocument,
  type HookSchemaDecl,
  type HookSourceUnit,
  type HookSchemaSummary,
  type WorkspaceHookSourceReader,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { serializeHooksDocument } from '../bundle/delivery/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import type { DiskCacheContext } from '../bundle/contract';
import { cacheMetadata } from './cacheSchema';
import { cacheShape, type Guard } from './cacheShape';
import { readCacheJson, writeCacheJson } from './diskCache';

const { record, array, literal, optional, union, tuple, text, number, boolean } = cacheShape;
const vec3 = tuple(number, number, number);
const span = record({
  file: text,
  start: cacheMetadata.position,
  end: cacheMetadata.position,
});
const unit = literal(
  'plain',
  'second',
  'ms',
  'degree',
  'texel',
  'unit',
  'block',
  'hz',
  'khz',
  'db',
  'lufs',
  'st',
  'cents',
  'percent',
);
const fieldType = union(
  record({ kind: literal('string', 'bool', 'vec2', 'vec3', 'asset') }),
  record({
    kind: literal('int', 'float'),
    min: optional(number),
    max: optional(number),
  }),
  record({ kind: literal('union'), values: array(text) }),
);
const value = union(
  record({ kind: literal('string', 'ref'), value: text, span }),
  record({ kind: literal('bool'), value: boolean, span }),
  record({
    kind: literal('number'),
    value: number,
    unit,
    raw: optional(text),
    span,
  }),
  record({ kind: literal('vec2'), value: tuple(number, number), unit, span }),
  record({ kind: literal('vec3'), value: vec3, unit, span }),
);
const schema: Guard<HookSchemaDecl> = record({
  id: text,
  namespace: text,
  name: text,
  exported: boolean,
  inline: boolean,
  targets: array(literal('anchor', 'volume', 'cue', 'meta')),
  fields: array(
    record({
      name: text,
      type: fieldType,
      optional: boolean,
      unit: optional(unit),
      defaultValue: optional(value),
      span,
    }),
  ),
  mcBlock: optional(text),
  span,
});
const props = array(record({ name: text, value, span }));
const parent = optional(
  union(
    record({ kind: literal('root') }),
    record({ kind: literal('bone', 'room', 'floor', 'surface'), id: text }),
  ),
);
const enclosure = record({
  kind: literal('enclosed', 'semi_open', 'open', 'outdoor'),
  enclosed: boolean,
  acousticProfile: optional(text),
  shelterRatio: optional(number),
});
const space = literal('2d', '3d');

// Sound preparation emits the untransformed hook document, without model-only extras.
const compiledValue = union(text, number, boolean, tuple(number, number), vec3);
const compiledProps: Guard<Readonly<Record<string, HookCompiledValue>>> = (
  value,
): value is Readonly<Record<string, HookCompiledValue>> =>
  cacheShape.object(value) && Object.values(value).every(compiledValue);
const compiledHook = { id: text, schema: text, props: compiledProps };
const spatialHook = {
  ...compiledHook,
  space,
  parent,
  ...cacheShape.fields(optional(text), 'room', 'bone', 'floor', 'mcBlock'),
};
const bounds = {
  min: vec3,
  max: vec3,
  obb: record({
    center: vec3,
    halfExtents: vec3,
    axes: tuple(vec3, vec3, vec3),
    rotation: vec3,
  }),
};
const compiledDocument: Guard<Omit<HooksDocument, 'colliders' | 'damageState'>> = record({
  schemaVersion: literal(HOOKS_DOCUMENT_SCHEMA_VERSION),
  assetId: text,
  schemas: array(schema),
  anchors: array(record({ ...spatialHook, position: vec3, normal: vec3, rotation: vec3 })),
  volumes: array(record({ ...spatialHook, ...bounds, enclosure: optional(enclosure) })),
  cues: array(
    record({
      ...compiledHook,
      clip: optional(text),
      ...cacheShape.fields(optional(number), 'at', 'from', 'to', 'frame'),
    }),
  ),
  meta: array(record({ ...compiledHook, target: optional(text) })),
  zones: array(
    record({
      ...compiledHook,
      ...bounds,
      schema: optional(text),
      parent,
      enclosure,
      shape: optional(literal('rect', 'octagon', 'box')),
    }),
  ),
});

export const isCanonicalSoundHooksJson = (value: string, assetId: string): boolean => {
  try {
    const document: unknown = JSON.parse(value);
    return (
      compiledDocument(document) &&
      document.assetId === assetId &&
      serializeHooksDocument(document) === value
    );
  } catch {
    return false;
  }
};

const volumeFields = {
  kind: literal('volume'),
  id: text,
  schema: text,
  parent,
  from: optional(vec3),
  to: optional(vec3),
  space,
  rotate: optional(vec3),
  enclosure: optional(enclosure),
  mcBlock: optional(text),
  props,
  span,
};

const sourceUnit: Guard<HookSourceUnit> = record({
  header: union(text, literal(null)),
  unitKind: literal('module', 'structure', 'model', 'sprite', 'sound', 'vfx', 'hooks'),
  id: text,
  file: text,
  imports: array(record({ path: text, alias: text, span })),
  schemas: array(schema),
  anchors: array(
    record({
      kind: literal('anchor'),
      id: text,
      schema: text,
      parent,
      at: optional(vec3),
      space,
      facing: optional(literal('north', 'south', 'east', 'west', 'up', 'down')),
      normal: optional(vec3),
      rotate: optional(vec3),
      mcBlock: optional(text),
      props,
      span,
    }),
  ),
  volumes: array(record(volumeFields)),
  componentVolumes: array(record({ ...volumeFields, component: text })),
  cues: array(
    record({
      kind: literal('cue'),
      id: text,
      schema: text,
      clip: optional(text),
      at: optional(number),
      from: optional(number),
      to: optional(number),
      frame: optional(number),
      props,
      span,
    }),
  ),
  meta: array(
    record({
      kind: literal('meta'),
      id: text,
      schema: text,
      target: optional(text),
      props,
      span,
    }),
  ),
  zones: array(
    record({
      kind: literal('zone'),
      id: text,
      schema: optional(text),
      parent,
      from: optional(vec3),
      to: optional(vec3),
      enclosure,
      shape: optional(literal('rect', 'octagon', 'box')),
      props,
      span,
    }),
  ),
  mcBlocks: array(
    record({
      kind: literal('target'),
      targetId: text,
      blockState: text,
      span,
    }),
  ),
});

interface CachedHookSource {
  readonly unit: HookSourceUnit;
  /** Validated signatures in the unit's declaration order; absent until schema validation. */
  readonly schemaSignatures?: readonly string[];
}

const cachedHookSource = record({
  unit: sourceUnit,
  schemaSignatures: optional(array(text)),
});
const validHookSource = (value: unknown): value is CachedHookSource =>
  cachedHookSource(value) &&
  (value.schemaSignatures === undefined ||
    value.schemaSignatures.length === value.unit.schemas.length);
const sourceIndex = cacheShape.dictionary(validHookSource);

export interface HookSourceCache {
  readonly read: WorkspaceHookSourceReader;
  readonly collectSchemas: () => readonly HookSchemaDecl[];
  readonly commit: () => void;
}

interface SourceIndexState {
  readonly keys: ReadonlyMap<string, string>;
  readonly entries: Record<string, CachedHookSource>;
}

const readHookSource = (state: SourceIndexState, file: DirectoryFile) => {
  const key = state.keys.get(file.path)!;
  const hit = state.entries[key];
  if (hit) return { ok: true, unit: hit.unit, diagnostics: [] };
  const parsed = parseHooksSource(file.source, file.path, { allowHostStatements: true });
  if (parsed.ok) state.entries[key] = { unit: parsed.unit };
  return parsed;
};

const readSourceSummaries = (
  file: DirectoryFile,
  state: SourceIndexState,
  read: WorkspaceHookSourceReader,
): readonly HookSchemaSummary[] => {
  const key = state.keys.get(file.path)!;
  const entry = state.entries[key];
  if (entry?.schemaSignatures) {
    const signatures = entry.schemaSignatures;
    return entry.unit.schemas.map((schema, index) => ({ schema, signature: signatures[index]! }));
  }
  const result = summarizeHookSchemas(file, read);
  if (!result.ok) throw failureFromDiagnostics(result.diagnostics.map(hookSourceFailure));
  const unit = state.entries[key]!.unit;
  const signatureById = new Map(
    result.schemas.map(({ schema, signature }) => [schema.id, signature]),
  );
  state.entries[key] = {
    unit,
    schemaSignatures: unit.schemas.map((schema) => signatureById.get(schema.id)!),
  };
  return result.schemas;
};

const collectSchemasFromIndex = (
  files: readonly DirectoryFile[],
  state: SourceIndexState,
  read: WorkspaceHookSourceReader,
): readonly HookSchemaDecl[] => {
  const summaries: HookSchemaSummary[] = [];
  for (const file of [...files].sort((a, b) => compareText(a.path, b.path))) {
    summaries.push(...readSourceSummaries(file, state, read));
  }
  const merged = collectWorkspaceHookSchemas(summaries);
  if (!merged.ok) throw failureFromDiagnostics(merged.diagnostics.map(hookSourceFailure));
  return merged.schemas;
};

/** One content-keyed index serves both sound import closures and workspace SDK schemas. */
export const createHookSourceCache = (
  files: readonly DirectoryFile[],
  hashes: ReadonlyMap<string, string>,
  cache: DiskCacheContext,
): HookSourceCache => {
  const indexKey = `hook-source-${cache.fingerprint}`;
  const cached =
    readCacheJson<Record<string, CachedHookSource>>(cache, indexKey, sourceIndex) ?? {};
  const keys = new Map<string, string>();
  const next: Record<string, CachedHookSource> = {};
  for (const file of files) {
    const key = digest(json([file.path, hashes.get(file.path)]));
    keys.set(file.path, key);
    const hit = cached[key];
    if (hit?.unit.file === file.path) next[key] = hit;
  }
  const state = { keys, entries: next };
  const read: WorkspaceHookSourceReader = (file) => readHookSource(state, file);
  return {
    read,
    collectSchemas: () => collectSchemasFromIndex(files, state, read),
    commit: () => {
      // Failed plans never call commit, leaving the last successful source index intact.
      const changed =
        Object.keys(cached).length !== Object.keys(next).length ||
        Object.entries(next).some(([key, entry]) => cached[key] !== entry);
      if (changed) writeCacheJson(cache, indexKey, next);
    },
  };
};
