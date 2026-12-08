import {
  SDK_TARGETS,
  generateRuntimeSdk,
  parseHooksSource,
  type DirectoryFile,
  type GeneratedSdkFile,
  type HookAstValue,
  type HookFieldType,
  type HookSchemaDecl,
  type SdkManifestAsset,
  type SdkManifestInput,
  type SdkTarget,
} from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { createPackBuilder } from '../packs/builder';
import { projectCatalogRuntimeAsset } from '../packs/runtimeProjector';
import { BuildFailure, type Artifact, type Catalog, type FailureDiagnostic } from './contract';

export const normalizeSdkTargets = (targets: readonly SdkTarget[]): readonly SdkTarget[] => {
  const chosen = new Set(targets);
  return SDK_TARGETS.filter((target) => chosen.has(target));
};

const buildSdkManifest = (
  workspaceName: string,
  catalog: Catalog,
  artifacts: readonly Artifact[],
): SdkManifestInput => {
  const builder = createPackBuilder(workspaceName, catalog.assets, artifacts);
  const resolve = {
    readBytes: builder.maybeBytes,
    emitAssetPath: (catalogPath: string | undefined) => catalogPath,
  };
  const assets: SdkManifestAsset[] = [];
  for (const entry of catalog.assets) {
    const converted = projectCatalogRuntimeAsset(
      entry.id,
      entry,
      builder.sourceFiles(entry.id),
      resolve,
    );
    if (converted) assets.push(converted);
  }
  assets.sort((a, b) => compareText(a.id, b.id));
  return { name: workspaceName, assets };
};

interface RecordedHookSchema {
  readonly file: string;
  readonly schema: HookSchemaDecl;
  readonly signature: string;
}

const stripAstValueSpan = (value: HookAstValue) => {
  switch (value.kind) {
    case 'string':
    case 'bool':
    case 'ref':
      return { kind: value.kind, value: value.value };
    case 'number':
    case 'vec2':
    case 'vec3':
      return { kind: value.kind, value: value.value, unit: value.unit };
  }
};

const canonicalFieldType = (type: HookFieldType) => {
  switch (type.kind) {
    case 'int':
    case 'float':
      return { kind: type.kind, min: type.min ?? null, max: type.max ?? null };
    case 'union':
      return { kind: type.kind, values: [...type.values] };
    default:
      return { kind: type.kind };
  }
};

const canonicalSchemaSignature = (schema: HookSchemaDecl): string =>
  JSON.stringify({
    id: schema.id,
    namespace: schema.namespace,
    name: schema.name,
    exported: schema.exported,
    inline: schema.inline,
    targets: [...schema.targets].sort(compareText),
    mcBlock: schema.mcBlock ?? null,
    fields: [...schema.fields]
      .sort((a, b) => compareText(a.name, b.name))
      .map((field) => ({
        name: field.name,
        type: canonicalFieldType(field.type),
        optional: field.optional,
        unit: field.unit ?? null,
        defaultValue: field.defaultValue ? stripAstValueSpan(field.defaultValue) : null,
      })),
  });

const schemaConflictDiagnostic = (
  record: RecordedHookSchema,
  message: string,
  hint: string,
): FailureDiagnostic => ({
  severity: 'error',
  code: 'hooks.schema.conflict',
  file: record.file,
  message,
  hint,
  location: {
    file: record.file,
    line: record.schema.span.start.line,
    column: record.schema.span.start.column,
  },
});

const throwHookSchemaConflict = (first: RecordedHookSchema, second: RecordedHookSchema): never => {
  const hint =
    'Rename one module or schema, or align both schema declarations so every emitted workspace hook schema ID has one canonical contract.';
  const message = `Conflicting workspace hook schema "${first.schema.id}" declared in "${first.file}" and "${second.file}".`;
  throw new BuildFailure(
    'hooks.schema.conflict',
    message,
    1,
    [
      schemaConflictDiagnostic(first, message, hint),
      schemaConflictDiagnostic(second, message, hint),
    ],
    hint,
  );
};

const collectWorkspaceHookSchemas = (
  files: readonly DirectoryFile[],
): readonly HookSchemaDecl[] => {
  const orderedFiles = [...files].sort((a, b) => compareText(a.path, b.path));
  const schemaMap = new Map<string, RecordedHookSchema>();
  for (const file of orderedFiles) {
    const parsed = parseHooksSource(file.source, file.path, {
      allowHostStatements: true,
    });
    for (const schema of parsed.unit.schemas) {
      const next: RecordedHookSchema = {
        file: file.path,
        schema,
        signature: canonicalSchemaSignature(schema),
      };
      const existing = schemaMap.get(schema.id);
      if (!existing) {
        schemaMap.set(schema.id, next);
      } else if (existing.signature !== next.signature) {
        throwHookSchemaConflict(existing, next);
      }
    }
  }
  return [...schemaMap.values()]
    .map((entry) => entry.schema)
    .sort((a, b) => compareText(a.id, b.id));
};

/** Generate deterministic runtime SDK files for the selected engine targets, including workspace hook schemas. */
export const generateBundleRuntimeSdk = (
  workspaceName: string,
  catalog: Catalog,
  artifacts: readonly Artifact[],
  targets: readonly SdkTarget[],
  files: readonly DirectoryFile[] = [],
): readonly GeneratedSdkFile[] => {
  const orderedTargets = normalizeSdkTargets(targets);
  if (orderedTargets.length === 0) return [];
  const manifest = buildSdkManifest(workspaceName, catalog, artifacts);
  const hookSchemas = collectWorkspaceHookSchemas(files);
  return orderedTargets.flatMap((target) =>
    generateRuntimeSdk(target, manifest, hookSchemas.length > 0 ? { hookSchemas } : undefined),
  );
};
