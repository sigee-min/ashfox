export { mergeVirtualLibraryFiles } from './imports';
export type { VirtualLibrarySearchMatch, VirtualModuleDescription } from './contract';
export {
  describeVirtualModule,
  extractSourceImports,
  filterVirtualLibraries,
  isLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  listVirtualLibraries,
  resolveImportPath,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from './resolve';
export { searchVirtualLibraries } from './search';
