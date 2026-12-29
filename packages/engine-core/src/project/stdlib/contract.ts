export interface VirtualModuleExport {
  readonly kind: string;
  readonly name: string;
  readonly target?: string;
  readonly expressions?: readonly { readonly slot: string; readonly variants: readonly string[] }[];
}

export interface VirtualModuleParam {
  readonly name: string;
  readonly type?: string;
  readonly defaultValue?: string;
}

export interface VirtualLibraryDescriptor {
  readonly specifier: string;
  readonly id: string;
  readonly logicalPath: string;
  readonly domain: string;
  readonly category: string;
  readonly module: string;
  readonly unitId: string;
}

export interface VirtualModuleDescription extends VirtualLibraryDescriptor {
  readonly imports: readonly string[];
  readonly exports: readonly VirtualModuleExport[];
  readonly params: readonly VirtualModuleParam[];
  readonly source: string;
}

export interface VirtualLibrarySearchOptions {
  readonly namespace?: string;
  readonly domain?: string;
  readonly kind?: string;
  readonly limit?: number;
}

export interface VirtualLibrarySearchMatch {
  readonly specifier: string;
  readonly id: string;
  readonly logicalPath: string;
  readonly namespace: string;
  readonly domain: string;
  readonly category: string;
  readonly module: string;
  readonly unitId: string;
  readonly score: number;
  readonly exports: readonly VirtualModuleExport[];
  readonly params: readonly VirtualModuleParam[];
  readonly matchedExports: readonly string[];
  readonly matchedKeywords: readonly string[];
}
