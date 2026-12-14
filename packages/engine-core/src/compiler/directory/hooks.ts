import { INDEX_PATH, modelDefaults } from '../../project/stdlib/defaults';
import { diagnosticDetails } from '@ashfox/internal-contracts';
import type { HookDiagnostic, HooksDocument, HookTransformContext } from '../../hooks/contract';
import {
  SourceFailureError,
  sourceLocation,
  type SourceFailure,
} from '../../project/source/failure';
import { checkWorkspaceModularity } from '../../hooks/modularityGuard';
import { normalizeWorkspacePath } from '../../hooks/modularityScan';
import { compileHooksForWorkspaceFile, hasHooksContent } from '../../hooks/resolve';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { supportsDeliveryFormat } from '../../project/directory/delivery';
import {
  extractSourceImports,
  isVirtualLibrarySpecifier,
  virtualLibraryLogicalPath,
} from '../../project/stdlib/resolve';
import type { WorkspaceEntrySelector } from '../../project/workspace';

export const buildModuleAliasMap = (
  config: Pick<DirectoryWorkspace, 'packages'>,
): ReadonlyMap<string, string> => {
  const aliases = new Map<string, string>();
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const subpath = mod.subpath.replace(/^\.\//u, '');
      const fullPath = normalizeWorkspacePath(pkg.root ? `${pkg.root}/${mod.path}` : mod.path);
      aliases.set(`${pkg.name}/${subpath}`, fullPath);
    }
  }
  return aliases;
};

const modelImports = (path: string, source: string) =>
  path === INDEX_PATH ? modelDefaults(source) : extractSourceImports(source);

const enqueueHookImports = (
  filePath: string,
  source: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  seen: ReadonlySet<string>,
  stack: string[],
  moduleAliases?: ReadonlyMap<string, string>,
): void => {
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  for (const spec of modelImports(filePath, source)) {
    const next = isVirtualLibrarySpecifier(spec)
      ? virtualLibraryLogicalPath(spec)
      : spec.startsWith('.')
        ? normalizeWorkspacePath(dir ? `${dir}/${spec}` : spec)
        : moduleAliases?.get(spec);
    if (next && !seen.has(next) && filesByPath.has(next)) stack.push(next);
  }
};

export const collectHookModuleClosure = (
  entryPaths: readonly string[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  moduleAliases?: ReadonlyMap<string, string>,
): ReadonlySet<string> => {
  const seen = new Set<string>();
  const stack = [...entryPaths];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const file = filesByPath.get(cur);
    if (file) enqueueHookImports(cur, file.source, filesByPath, seen, stack, moduleAliases);
  }
  return seen;
};

export const assertSoundWorkspaceBudget = (
  path: string,
  sources: number,
  total: {
    readonly outputFrames: number;
    readonly eventFrames: number;
    readonly weightedFrames: number;
  },
): void => {
  if (
    sources > 64 ||
    total.outputFrames > 23040000 ||
    total.eventFrames > 48000000 ||
    total.weightedFrames > 384000000
  ) {
    throw new SourceFailureError([
      {
        code: 'sound.budget',
        file: path,
        message: `sound workspace budget exceeded: sources=${sources}/64, rawFrames=${total.outputFrames}/23040000, eventFrames=${total.eventFrames}/48000000, weightedFrames=${total.weightedFrames}/384000000`,
      },
    ]);
  }
};

const checkPackSounds = (
  pack: NonNullable<DirectoryWorkspace['packs']>[number],
  exportsByName: ReadonlyMap<string, DirectoryWorkspace['exports'][number]>,
  soundsOf: (entry: WorkspaceEntrySelector) => readonly { readonly variant: string }[] | undefined,
): void => {
  if (pack.format !== 'minecraft_java') return;
  for (const sound of pack.sounds) {
    const target = exportsByName.get(sound.source)!;
    const available = soundsOf(target.entry);
    if (!available) throw new Error('Pack sound source kind mismatch: ' + sound.source);
    const set = new Set(available.map((s) => s.variant));
    if (sound.variants !== 'all' && sound.variants.some((v) => !set.has(v.id))) {
      throw new Error('Unknown sound variant in pack: ' + pack.name + '/' + sound.id);
    }
  }
};

export const directoryCompilationExportsCheck = (
  config: DirectoryWorkspace,
  productsByEntry: ReadonlyMap<
    string,
    { readonly kind: 'sprite' | 'model' | 'sound' | 'structure' | 'vfx' | 'world' }
  >,
  soundsOf: (entry: WorkspaceEntrySelector) => readonly { readonly variant: string }[] | undefined,
  entryKey: (e: WorkspaceEntrySelector) => string,
): void => {
  for (const target of config.exports) {
    const p = productsByEntry.get(entryKey(target.entry));
    if (!p) {
      throw new Error('Missing compiled product for export "' + target.name + '".');
    }
    if (!supportsDeliveryFormat(p.kind, target.format)) {
      throw new Error('Export format does not match entry kind: ' + target.name);
    }
  }
  const exportsByName = new Map(config.exports.map((target) => [target.name, target]));
  for (const pack of config.packs ?? []) checkPackSounds(pack, exportsByName, soundsOf);
};

export interface DirectoryFailure {
  readonly ok: false;
  readonly diagnostics: readonly SourceFailure[];
}

/** Maps a hook diagnostic to the closed source failure; position lives only in `location`. */
export const hookSourceFailure = (d: HookDiagnostic): SourceFailure => {
  const location = sourceLocation(d.file, d.span);
  return {
    ...diagnosticDetails(d),
    code: d.code,
    file: d.file,
    message: d.message,
    ...(d.hint !== undefined ? { hint: d.hint } : {}),
    ...(location ? { location } : {}),
  };
};

export const checkDirectoryModularity = (
  files: readonly DirectoryFile[],
): DirectoryFailure | null => {
  const res = checkWorkspaceModularity(files);
  if (res.ok) return null;
  return {
    ok: false,
    diagnostics: res.diagnostics.filter((d) => d.severity === 'error').map(hookSourceFailure),
  };
};

export const resolveDirectoryHooks = (
  entryPath: string,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  nonModelPaths?: Set<string>,
  context?: HookTransformContext,
  moduleAliases?: ReadonlyMap<string, string>,
): { readonly hooks?: HooksDocument; readonly failure?: DirectoryFailure } => {
  const res = compileHooksForWorkspaceFile(entryPath, filesByPath, context, moduleAliases);
  for (const p of res.referencedPaths) nonModelPaths?.add(p);
  if (!res.ok) {
    return {
      failure: {
        ok: false,
        diagnostics: res.diagnostics.map(hookSourceFailure),
      },
    };
  }
  return { hooks: hasHooksContent(res.document) ? res.document : undefined };
};
