import { evaluateWorldAudit, type WorldAuditReport } from '../audit/world';
import {
  compileDirectoryWorkspace,
  type DirectoryProduct as CompiledDirectoryProduct,
} from '../compiler/directory/compile';
import { compileFailure } from '../compiler/directory/registry';
import type { StructureAuditEvaluator } from '../compiler/structure/contract';
import type { DirectoryFile, DirectoryWorkspace } from '../project/directory/contract';
import type { SourceFailure } from '../project/source/failure';
import { emitVfxGlb } from './targets/gltf/vfx/vfxGltf';
import { buildWorldGltfBundle, type WorldGltfBundle } from './targets/gltf/world/worldGltf';

type ExportedVfxProduct = Extract<CompiledDirectoryProduct, { readonly kind: 'vfx' }> & {
  readonly glb: Uint8Array;
};

type ExportedWorldProduct = Extract<CompiledDirectoryProduct, { readonly kind: 'world' }> & {
  readonly bundle: WorldGltfBundle;
  readonly audit: WorldAuditReport;
};

export type DirectoryProduct =
  | Exclude<CompiledDirectoryProduct, { readonly kind: 'vfx' } | { readonly kind: 'world' }>
  | ExportedVfxProduct
  | ExportedWorldProduct;

interface ExportDirectoryWarning {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint?: string;
}

export type DirectoryCompilation =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly sourceHash: string;
      readonly buildKey: string;
      readonly products: readonly DirectoryProduct[];
      readonly warnings?: readonly ExportDirectoryWarning[];
    }
  | { readonly ok: false; readonly diagnostics: readonly SourceFailure[] };

const attachProductExports = (product: CompiledDirectoryProduct): DirectoryProduct => {
  if (product.kind === 'vfx') return { ...product, glb: emitVfxGlb(product.vfx) };
  if (product.kind === 'world') {
    const bundle = buildWorldGltfBundle(product.world);
    return { ...product, bundle, audit: evaluateWorldAudit(product.world, bundle) };
  }
  return product;
};

/** Compiles a directory workspace via `compiler/` and attaches GLB export bundles in `export/`. */
export const exportDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
): DirectoryCompilation => {
  const compiled = compileDirectoryWorkspace(
    configuration,
    files,
    evaluateStructureAudit,
    useCache,
    virtualLibraries,
  );
  if (!compiled.ok) return compiled;
  try {
    return {
      ...compiled,
      products: Object.freeze(compiled.products.map(attachProductExports)),
    };
  } catch (error) {
    return compileFailure(error);
  }
};
