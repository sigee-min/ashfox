import { compareText } from '@ashfox/internal-contracts';
import { packageTarget } from '../project/workspace/graph/libraries';
import type { Bindings } from '../project/stdlib/defaults';
import type { CompiledModel } from '../model/compiled';
import { nodeOrigin } from '../model/scene';
import {
  createHookDiagnostic,
  HOOKS_DOCUMENT_SCHEMA_VERSION,
  type HookMcBlockDecl,
  type HookAnchorDecl,
  type HookAnchorPlacement,
  type HookAstValue,
  type HookBoneTransform,
  type HookDiagnostic,
  type HookFieldType,
  type HookParseResult,
  type HookSchemaDecl,
  type HooksDocument,
  type HookSourceUnit,
  type HookTransformContext,
} from './contract';
import { normalizeWorkspacePath } from './modularityScan';
import { parseHooksSource } from './parse';
import { propagateHooksTransforms, transformAnchor } from './transform';
import { validateHooksUnit } from './validate';

export interface WorkspaceHookFile {
  readonly path: string;
  readonly source: string;
}

/** Read the host-aware hooks syntax for one source, independently of its import closure. */
export type WorkspaceHookSourceReader = (file: WorkspaceHookFile) => HookParseResult;

const readWorkspaceHookSource: WorkspaceHookSourceReader = (file) =>
  parseHooksSource(file.source, file.path, { allowHostStatements: true });

interface CompiledWorkspaceHooksResult {
  readonly ok: boolean;
  readonly unit: HookSourceUnit;
  readonly document: HooksDocument;
  readonly referencedPaths: readonly string[];
  readonly usedAliasesByFile: ReadonlyMap<string, ReadonlySet<string>>;
  readonly diagnostics: readonly HookDiagnostic[];
}

/** Source-owned, validated declaration and its span-independent contract identity. */
export interface HookSchemaSummary {
  readonly schema: HookSchemaDecl;
  readonly signature: string;
}

type HookSchemaResult<T> =
  | { readonly ok: true; readonly schemas: readonly T[] }
  | { readonly ok: false; readonly diagnostics: readonly HookDiagnostic[] };

/**
 * Validate the source-owned schema declarations independently of entry-specific hook instances.
 * Each schema belongs to one file, even when that file is imported by multiple entries.
 */
export const summarizeHookSchemas = (
  file: WorkspaceHookFile,
  readSource: WorkspaceHookSourceReader = readWorkspaceHookSource,
): HookSchemaResult<HookSchemaSummary> => {
  const parsed = readSource(file);
  if (!parsed.ok) return { ok: false, diagnostics: parsed.diagnostics };
  if (parsed.unit.schemas.length === 0) return { ok: true, schemas: [] };
  const validated = validateHooksUnit({
    ...parsed.unit,
    anchors: [],
    volumes: [],
    cues: [],
    meta: [],
    zones: [],
    mcBlocks: [],
  });
  if (!validated.ok) return { ok: false, diagnostics: validated.diagnostics };
  return {
    ok: true,
    schemas: validated.document.schemas.map((schema) => ({
      schema,
      signature: JSON.stringify({
        id: schema.id,
        namespace: schema.namespace,
        name: schema.name,
        exported: schema.exported,
        inline: schema.inline,
        targets: [...schema.targets].sort(compareText),
        capability: schema.capability ?? null,
        mcBlock: schema.mcBlock ?? null,
        fields: [...schema.fields]
          .sort((a, b) => compareText(a.name, b.name))
          .map((field) => {
            const type: HookFieldType = field.type;
            const dv: HookAstValue | undefined = field.defaultValue;
            return {
              name: field.name,
              type:
                type.kind === 'int' || type.kind === 'float'
                  ? { kind: type.kind, min: type.min ?? null, max: type.max ?? null }
                  : type.kind === 'union'
                    ? type
                    : { kind: type.kind },
              optional: field.optional,
              unit: field.unit ?? null,
              defaultValue: !dv
                ? null
                : dv.kind === 'number' || dv.kind === 'vec2' || dv.kind === 'vec3'
                  ? { kind: dv.kind, value: dv.value, unit: dv.unit }
                  : { kind: dv.kind, value: dv.value },
            };
          }),
      }),
    })),
  };
};

/** Merge source summaries in canonical path order, rejecting conflicting definitions. */
export const collectWorkspaceHookSchemas = (
  summaries: readonly HookSchemaSummary[],
): HookSchemaResult<HookSchemaDecl> => {
  const ordered = [...summaries].sort((a, b) =>
    compareText(a.schema.span.file, b.schema.span.file),
  );
  const schemas = new Map<string, HookSchemaSummary>();
  for (const next of ordered) {
    const existing = schemas.get(next.schema.id);
    if (!existing) schemas.set(next.schema.id, next);
    else if (existing.signature !== next.signature) {
      const first = existing.schema;
      const second = next.schema;
      const message = `Conflicting workspace hook schema "${first.id}" declared in "${first.span.file}" and "${second.span.file}".`;
      const hint =
        'Rename one module or schema, or align both schema declarations so every emitted workspace hook schema ID has one canonical contract.';
      return {
        ok: false,
        diagnostics: [first, second].map((schema) =>
          createHookDiagnostic('hooks.schema.conflict', message, schema.span, schema.id, { hint }),
        ),
      };
    }
  }
  return {
    ok: true,
    schemas: [...schemas.values()].map((r) => r.schema).sort((a, b) => compareText(a.id, b.id)),
  };
};

const resolveHookImportTarget = (
  ownerPath: string,
  specifier: string,
  packages?: Bindings['packages'],
): string => {
  if (!specifier.startsWith('.')) return packageTarget(packages ?? [], ownerPath, specifier) ?? '';
  const dir = ownerPath.includes('/') ? ownerPath.slice(0, ownerPath.lastIndexOf('/')) : '';
  return normalizeWorkspacePath(dir ? `${dir}/${specifier}` : specifier);
};

/** Build a canonical empty `HooksDocument` for an asset without declared hooks or schemas. */
export const emptyHooksDocument = (assetId: string): HooksDocument =>
  Object.freeze({
    schemaVersion: HOOKS_DOCUMENT_SCHEMA_VERSION,
    assetId,
    schemas: Object.freeze([]),
    anchors: Object.freeze([]),
    volumes: Object.freeze([]),
    cues: Object.freeze([]),
    meta: Object.freeze([]),
    zones: Object.freeze([]),
  });

/** Returns true when a compiled hooks document contains any emitted hook items, schemas, or colliders. */
export const hasHooksContent = (doc: HooksDocument | undefined): boolean =>
  Boolean(
    doc &&
    (doc.schemas.length > 0 ||
      doc.anchors.length > 0 ||
      doc.volumes.length > 0 ||
      doc.cues.length > 0 ||
      doc.meta.length > 0 ||
      doc.zones.length > 0 ||
      doc.damageState !== undefined ||
      doc.colliders !== undefined),
  );

/** Collect import aliases referenced by schema prefixes or `asset` field values in a unit. */
export const collectUsedHookAliases = (unit: HookSourceUnit): ReadonlySet<string> => {
  const aliases = new Set(unit.imports.map((imp) => imp.alias));
  const used = new Set<string>();
  const record = (raw: string) => {
    const head = raw.split('.')[0]!;
    if (aliases.has(head)) used.add(head);
  };
  for (const schema of unit.schemas)
    for (const field of schema.fields)
      if (field.type.kind === 'asset' && field.defaultValue?.kind === 'ref')
        record(field.defaultValue.value);
  for (const decl of [
    ...unit.anchors,
    ...unit.volumes,
    ...unit.componentVolumes,
    ...unit.cues,
    ...unit.meta,
    ...unit.zones,
  ]) {
    if (decl.schema?.includes('.')) record(decl.schema);
    for (const prop of decl.props) if (prop.value.kind === 'ref') record(prop.value.value);
  }
  return used;
};

const collectUnitClosure = (
  filePath: string,
  filesByPath: ReadonlyMap<string, WorkspaceHookFile>,
  unitsByPath: Map<string, HookSourceUnit>,
  parseDiags: HookDiagnostic[],
  visiting: Set<string>,
  readSource: WorkspaceHookSourceReader,
  packages?: Bindings['packages'],
): void => {
  if (unitsByPath.has(filePath) || visiting.has(filePath)) return;
  const file = filesByPath.get(filePath);
  if (!file) return;
  visiting.add(filePath);
  const parsed = readSource(file);
  parseDiags.push(...parsed.diagnostics);
  const imports = parsed.unit.imports.map((imp) => ({
    ...imp,
    path: resolveHookImportTarget(filePath, imp.path, packages),
  }));
  unitsByPath.set(filePath, { ...parsed.unit, imports });
  for (const imp of imports) {
    collectUnitClosure(
      imp.path,
      filesByPath,
      unitsByPath,
      parseDiags,
      visiting,
      readSource,
      packages,
    );
  }
  visiting.delete(filePath);
};

function instantiateAnchors(
  placements: readonly HookAnchorPlacement[],
  diagnostics: HookDiagnostic[],
) {
  const anchors: HookAnchorDecl[] = [];
  const mcBlocks: HookMcBlockDecl[] = [];
  for (const placement of placements) {
    const { span, decl, instance, kind } = placement;
    if (!decl) {
      diagnostics.push(
        createHookDiagnostic(
          'hooks.unbound-anchor',
          'Cannot bind anchor at ' + (instance || span.file),
          span,
          instance,
        ),
      );
      continue;
    }
    if (decl.kind === 'target') mcBlocks.push({ ...decl, targetId: instance + decl.targetId });
    else anchors.push({ ...decl, id: kind === 'socket' ? decl.id : instance + decl.id, placement });
  }
  return { anchors, mcBlocks };
}

/** Build a `HookTransformContext` with bone hierarchy transforms from compiled scene nodes. */
export const buildHooksBoneContext = ({
  scene: { nodes },
  states,
}: CompiledModel): HookTransformContext => {
  const bones: Record<string, HookBoneTransform> = {};
  for (const node of Object.values(nodes)) {
    if (node.kind !== 'bone') continue;
    const origin = nodeOrigin(node);
    const parent = node.parentId ? nodes[node.parentId] : undefined;
    const parentOrigin = parent?.kind === 'bone' ? nodeOrigin(parent) : [0, 0, 0];
    bones[node.id] = {
      id: node.id,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      translation: [
        origin[0] - parentOrigin[0]!,
        origin[1] - parentOrigin[1]!,
        origin[2] - parentOrigin[2]!,
      ],
      rotation: node.transform.rotation,
      scale: node.transform.scale,
    };
  }
  return { bones, states };
};

const parentIdsFromContext = (context?: HookTransformContext) =>
  context
    ? {
        ...(context.bones ? { bones: Object.keys(context.bones) } : {}),
        ...(context.rooms ? { rooms: Object.keys(context.rooms) } : {}),
        ...(context.floors ? { floors: Object.keys(context.floors) } : {}),
      }
    : undefined;

function validateParts(
  unit: HookSourceUnit,
  document: HooksDocument,
  context: HookTransformContext | undefined,
  diagnostics: HookDiagnostic[],
) {
  const bound = new Set<string>();
  const states = context?.states;
  const spans = new Map(unit.anchors.map((a) => [a.id, a.span]));
  for (const anchor of document.anchors) {
    const cap = anchor.capability;
    if (cap?.kind !== 'hinge' && cap?.kind !== 'slide') continue;
    const index = states?.parts.findIndex((part) => part.joint === cap.target) ?? -1;
    const pivot = transformAnchor(
      { ...anchor, parent: { kind: 'bone', id: cap.target }, position: [0, 0, 0] },
      context,
    ).position;
    const extent = cap.kind === 'hinge' ? cap.swingDegrees : cap.travelBlocks * 16;
    if (
      !states ||
      bound.has(cap.target) ||
      !states.parts[index]?.motion.startsWith(cap.kind + '_') ||
      pivot.some((v, i) => Math.abs(v - anchor.position[i]!) > 1e-6) ||
      Math.max(...states.poses.map((p) => Math.abs(p.values[index]!))) !== extent
    )
      diagnostics.push(
        createHookDiagnostic(
          'hooks.invalid-part-binding',
          'Anchor ' +
            anchor.id +
            ' requires a unique movable part matching its pivot, motion and extent.',
          spans.get(anchor.id)!,
          cap.target,
        ),
      );
    bound.add(cap.target);
  }
}

/**
 * Parse, validate against imported schema modules, and transform hooks for a workspace asset file.
 */
export const compileHooksForWorkspaceFile = (
  entryPath: string,
  filesByPath: ReadonlyMap<string, WorkspaceHookFile> & Bindings,
  context?: HookTransformContext,
  packages = filesByPath.packages,
  readSource: WorkspaceHookSourceReader = readWorkspaceHookSource,
): CompiledWorkspaceHooksResult => {
  const normalizedEntry = normalizeWorkspacePath(entryPath);
  const unitsByPath = new Map<string, HookSourceUnit>();
  const parseDiags: HookDiagnostic[] = [];
  collectUnitClosure(
    normalizedEntry,
    filesByPath,
    unitsByPath,
    parseDiags,
    new Set(),
    readSource,
    packages,
  );
  const entry =
    unitsByPath.get(normalizedEntry) ??
    readWorkspaceHookSource({ path: normalizedEntry, source: '' }).unit;
  const unit = context?.placedAnchors
    ? { ...entry, ...instantiateAnchors(context.placedAnchors, parseDiags) }
    : entry;
  const importedUnits = Object.fromEntries(unitsByPath);
  const validated = validateHooksUnit(unit, {
    importedUnits,
    validParentIds: parentIdsFromContext(context),
  });
  const volumes = [...validated.document.volumes];
  const diagnostics = [...parseDiags, ...validated.diagnostics];
  for (const placed of context?.placedVolumes ?? []) {
    const path = normalizeWorkspacePath(placed.path);
    const owner = validateHooksUnit(
      {
        ...unitsByPath.get(path)!,
        unitKind: 'model',
        anchors: [],
        volumes: placed.volumes,
        cues: [],
        meta: [],
        zones: [],
        mcBlocks: [],
      },
      { importedUnits, validParentIds: parentIdsFromContext(context) },
    );
    volumes.push(...owner.document.volumes);
    diagnostics.push(...owner.diagnostics);
  }
  const owned = { ...validated.document, volumes: Object.freeze(volumes) };
  const document = context ? propagateHooksTransforms(owned, context) : owned;
  const usedAliasesByFile = new Map<string, ReadonlySet<string>>();
  for (const [filePath, loaded] of unitsByPath) {
    usedAliasesByFile.set(filePath, collectUsedHookAliases(loaded));
  }
  if (!diagnostics.length) validateParts(unit, document, context, diagnostics);
  return Object.freeze({
    ok: diagnostics.length === 0,
    unit,
    document,
    referencedPaths: Object.freeze([...unitsByPath.keys()].sort(compareText)),
    usedAliasesByFile,
    diagnostics: Object.freeze(diagnostics),
  });
};
