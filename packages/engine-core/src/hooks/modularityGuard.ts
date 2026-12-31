import { isLibraryLogicalPath } from '../project/stdlib/resolve';
import { compareText } from '@ashfox/internal-contracts';
import { createHookDiagnostic, type HookDiagnostic, type HookSourceSpan } from './contract';
import {
  analyzeModularityFile,
  normalizeWorkspacePath,
  type FileFacts,
  type SchemaRec,
} from './modularityScan';
import { parseHooksSource } from './parse';

interface ModularityFileInput {
  readonly path: string;
  readonly source: string;
}

interface BoilerplateOccurrence {
  readonly file: string;
  readonly kind: string;
  readonly id: string;
  readonly line: number;
  readonly column: number;
  readonly span: HookSourceSpan;
}

interface DuplicateBoilerplateGroup {
  readonly hash: string;
  readonly kind: string;
  readonly occurrences: readonly BoilerplateOccurrence[];
}

interface ModularityGuardResult {
  readonly ok: boolean;
  readonly diagnostics: readonly HookDiagnostic[];
  readonly duplicateGroups: readonly DuplicateBoilerplateGroup[];
}

const inferStdDomain = (file: string, blockKind: string): string => {
  if (
    file.includes('/models/') ||
    /^(?:surface|component|bone|motion|rig|skeleton|stamp)$/u.test(blockKind)
  ) {
    return 'model';
  }
  if (file.includes('/sprites/') || /^(?:mask|material)$/u.test(blockKind)) return 'sprite';
  if (file.includes('/sounds/') || /^(?:voice|seq|sequence)$/u.test(blockKind)) return 'sound';
  if (file.includes('/structures/') || /^(?:prefab|floor|room|facade)$/u.test(blockKind)) {
    return 'structure';
  }
  if (file.includes('/vfx/') || /^(?:element|emitter|palette)$/u.test(blockKind)) return 'vfx';
  return 'core';
};

const collectDuplicates = (facts: readonly FileFacts[]) => {
  const buckets = new Map<string, { kind: string; items: BoilerplateOccurrence[] }>();
  for (const f of facts) {
    for (const b of f.blocks) {
      const entry = buckets.get(b.hash) ?? { kind: b.kind, items: [] };
      const s = b.span.start;
      entry.items.push({
        file: f.file,
        kind: b.kind,
        id: b.id,
        line: s.line,
        column: s.column,
        span: b.span,
      });
      buckets.set(b.hash, entry);
    }
  }
  const diagnostics: HookDiagnostic[] = [];
  const groups: DuplicateBoilerplateGroup[] = [];
  for (const [hash, bucket] of [...buckets.entries()].sort((a, b) => compareText(a[0], b[0]))) {
    const distinct = new Set(bucket.items.map((item) => item.file));
    if (distinct.size < 2) continue;
    const ordered = [...bucket.items].sort(
      (a, b) => compareText(a.file, b.file) || a.line - b.line || a.column - b.column,
    );
    const userItems = ordered.filter((item) => !isLibraryLogicalPath(item.file));
    if (userItems.length === 0) continue;
    groups.push(Object.freeze({ hash, kind: bucket.kind, occurrences: Object.freeze(ordered) }));
    const peers = [...distinct].sort(compareText).join(', ');
    for (const o of userItems) {
      const domain = inferStdDomain(o.file, o.kind);
      const [remedy, hint] =
        o.kind === 'volume'
          ? [
              'declare it once in the component these models share',
              'A component volume is placed on each model that uses the component.',
            ]
          : [
              `extract into a shared module and import it. Hint: ashfox library std list ${domain}`,
              `Run 'ashfox library std list ${domain}' to reuse an existing standard module.`,
            ];
      const msg = `Duplicate inline ${o.kind} block (${hash.slice(0, 15)}) across files (${peers}); ${remedy}.`;
      diagnostics.push(
        createHookDiagnostic(
          'modular.duplicate-boilerplate',
          msg,
          o.span,
          `${o.file}#${o.kind}:${o.id}`,
          { hint },
        ),
      );
    }
  }
  return { diagnostics, groups };
};

const indexSchemaUses = (facts: readonly FileFacts[]) => {
  const qualified = new Set<string>();
  const importedByModule = new Map<string, Set<string>>();
  for (const f of facts) {
    const byAlias = new Map<string, string[]>();
    for (const ref of f.qualRefs) {
      qualified.add(ref);
      const dot = ref.indexOf('.');
      const alias = ref.slice(0, dot);
      const names = byAlias.get(alias) ?? [];
      names.push(ref.slice(dot + 1));
      byAlias.set(alias, names);
    }
    for (const i of f.imports) {
      const names = byAlias.get(i.alias);
      if (!names) continue;
      const used = importedByModule.get(i.resolved) ?? new Set<string>();
      for (const name of names) used.add(name);
      importedByModule.set(i.resolved, used);
    }
  }
  return { qualified, importedByModule };
};

const schemaQualifiedName = (s: SchemaRec): string => (s.ns ? `${s.ns}.${s.name}` : s.name);

const fileHygiene = (
  f: FileFacts,
  uses: {
    readonly qualified: ReadonlySet<string>;
    readonly importedByModule: ReadonlyMap<string, ReadonlySet<string>>;
  },
): readonly HookDiagnostic[] => {
  const out: HookDiagnostic[] = [];
  const isStdLib = isLibraryLogicalPath(f.file);
  for (const s of f.schemas) {
    if (s.inline) {
      const m = `Inline schema "${s.name}" is forbidden in ${f.unitKind} file "${f.file}"; move it to a module with "export schema" and import it.`;
      out.push(
        createHookDiagnostic(
          'hooks.inline-schema-forbidden',
          m,
          s.span,
          `${f.file}#schema:${s.name}`,
        ),
      );
    } else if (
      !isStdLib &&
      !(
        f.localRefs.has(s.name) ||
        uses.qualified.has(schemaQualifiedName(s)) ||
        (uses.importedByModule.get(f.file)?.has(s.name) ?? false)
      )
    ) {
      const q = schemaQualifiedName(s);
      out.push(
        createHookDiagnostic(
          'modular.unused-schema',
          `Unused schema "${q}" declared in "${f.file}".`,
          s.span,
          `${f.file}#schema:${q}`,
          { severity: 'warning' },
        ),
      );
    }
  }
  for (const i of f.imports) {
    if (!f.usedAliases.has(i.alias)) {
      out.push(
        createHookDiagnostic(
          'modular.unused-import',
          `Unused import "${i.path}" (alias "${i.alias}") in "${f.file}".`,
          i.span,
          `${f.file}#import:${i.alias}`,
          { severity: 'warning' },
        ),
      );
    }
  }
  return out;
};

/** A module has no model frame: only a component, room or floor can own its volumes. */
const freeVolumes = (file: ModularityFileInput, facts: FileFacts): readonly HookDiagnostic[] =>
  facts.unitKind !== 'module' || !file.source.includes('volume')
    ? []
    : parseHooksSource(file.source, facts.file, { allowHostStatements: true })
        .unit.volumes.filter((v) => v.parent?.kind !== 'room' && v.parent?.kind !== 'floor')
        .map((v) =>
          createHookDiagnostic(
            'hooks.unbound-volume',
            `Volume "${v.id}" in module "${facts.file}" has no spatial owner; declare it in a component or a model.`,
            v.span,
            `${facts.file}#volume:${v.id}`,
          ),
        );

const cmpDiag = (a: HookDiagnostic, b: HookDiagnostic): number =>
  compareText(a.file, b.file) ||
  a.line - b.line ||
  a.column - b.column ||
  compareText(a.code, b.code);

export const checkWorkspaceModularity = (
  files: readonly ModularityFileInput[],
): ModularityGuardResult => {
  const known = new Set(files.map((f) => normalizeWorkspacePath(f.path)));
  const facts = files.map((file) => analyzeModularityFile(file, known));
  const dup = collectDuplicates(facts);
  const uses = indexSchemaUses(facts);
  const hygiene = facts.flatMap((f) => fileHygiene(f, uses));
  const unbound = files.flatMap((file, i) => freeVolumes(file, facts[i]!));
  const diagnostics = Object.freeze([...dup.diagnostics, ...hygiene, ...unbound].sort(cmpDiag));
  return Object.freeze({
    ok: !diagnostics.some((d) => d.severity === 'error'),
    diagnostics,
    duplicateGroups: Object.freeze(dup.groups),
  });
};
