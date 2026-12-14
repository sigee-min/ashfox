export { mergeVirtualLibraryFiles } from './imports';
export type { VirtualLibrarySearchMatch, VirtualModuleDescription } from './contract';
export {
  buildStdPackageEntry,
  describeVirtualModule,
  extractSourceImports,
  filterVirtualLibraries,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  listVirtualLibraries,
  resolveImportPath,
  resolveSourceImport,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from './resolve';
export { searchVirtualLibraries } from './search';
