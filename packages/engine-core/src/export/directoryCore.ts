import {
  compileNonWorldDirectoryWorkspace,
  compileVfxEntry,
  type PreparedVfxEntry,
  type NonWorldDirectoryProduct as Product,
} from '../compiler/directory/compile';
import {
  compileFailure,
  type DirectoryCompilationOf,
  type EntryProductBase,
} from '../compiler/directory/workspace';
import { emitVfxGlb } from './targets/gltf/vfx/vfxGltf';

type Vfx = Extract<Product, { kind: 'vfx' }>;
export type NonWorldExportProduct = Exclude<Product, Vfx> | (Vfx & { readonly glb: Uint8Array });
export type NonWorldDirectoryCompilation = DirectoryCompilationOf<NonWorldExportProduct>;

const exportVfx = (product: Vfx) => ({
  ...product,
  glb: emitVfxGlb(product.vfx, product.look),
});

export const exportPreparedVfx = (prepared: PreparedVfxEntry) =>
  exportVfx(compileVfxEntry(prepared));

export const exportProducts = <W extends EntryProductBase & { kind: 'world' }, E extends W>(
  compiled: DirectoryCompilationOf<Product | W>,
  exportWorld: (product: W) => E,
): DirectoryCompilationOf<NonWorldExportProduct | E> => {
  if (!compiled.ok) return compiled;
  try {
    const products = compiled.products.map((product): NonWorldExportProduct | E => {
      if (product.kind === 'world') return exportWorld(product);
      if (product.kind === 'vfx') return exportVfx(product);
      return product;
    });
    return { ...compiled, products: Object.freeze(products) };
  } catch (error) {
    return compileFailure(error);
  }
};

export const exportNonWorldDirectoryWorkspace = (
  ...args: Parameters<typeof compileNonWorldDirectoryWorkspace>
): NonWorldDirectoryCompilation =>
  exportProducts<never, never>(compileNonWorldDirectoryWorkspace(...args), (p) => p);
