import {
  compileNonWorldDirectoryWorkspace,
  type NonWorldDirectoryProduct as CompiledNonWorldProduct,
} from '../compiler/directory/compileCore';
import { compileFailure } from '../compiler/directory/registry';
import type { StructureAuditEvaluator } from '../compiler/structure/contract';
import type { DirectoryFile, DirectoryWorkspace } from '../project/directory/contract';
import type { SourceFailure } from '../project/source/failure';
import type { AshfoxSettingsOverride } from '../settings';
import { emitVfxGlb } from './targets/gltf/vfx/vfxGltf';

type ExportedVfxProduct = Extract<CompiledNonWorldProduct, { readonly kind: 'vfx' }> & {
  readonly glb: Uint8Array;
};

export type NonWorldExportProduct =
  Exclude<CompiledNonWorldProduct, { readonly kind: 'vfx' }> | ExportedVfxProduct;

interface ExportDirectoryWarning {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
}

export type NonWorldDirectoryCompilation =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly sourceHash: string;
      readonly buildKey: string;
      readonly products: readonly NonWorldExportProduct[];
      readonly warnings?: readonly ExportDirectoryWarning[];
    }
  | { readonly ok: false; readonly diagnostics: readonly SourceFailure[] };

const attachNonWorldExports = (product: CompiledNonWorldProduct): NonWorldExportProduct =>
  product.kind === 'vfx' ? { ...product, glb: emitVfxGlb(product.vfx) } : product;

/** Compiles a non-world directory workspace via `compiler/` and attaches VFX GLB export in `export/`. */
export const exportNonWorldDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): NonWorldDirectoryCompilation => {
  const compiled = compileNonWorldDirectoryWorkspace(
    configuration,
    files,
    evaluateStructureAudit,
    useCache,
    virtualLibraries,
    settings,
  );
  if (!compiled.ok) return compiled;
  try {
    return {
      ...compiled,
      products: Object.freeze(compiled.products.map(attachNonWorldExports)),
    };
  } catch (error) {
    return compileFailure(error);
  }
};
