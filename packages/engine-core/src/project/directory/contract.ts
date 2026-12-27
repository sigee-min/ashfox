import type { Defaults, PackageDependency } from '../workspace/contract';
import type { DirectoryPack } from './pack';
import type { SdkTarget } from '../../sdk/contract';
import type { AshfoxSettingsOverride } from '../../settings/contract';
import type {
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  WorkspacePackage,
  WorkspaceEntrySelector,
} from '../workspace';
import type { DeliveryTargetOptions } from './delivery';

export type DirectoryExport = Readonly<{
  name: string;
  entry: WorkspaceEntrySelector;
  directory: string;
}> &
  DeliveryTargetOptions;
/** Root configuration only. Sources are sibling files; products are never input. */
export interface DirectoryWorkspace {
  readonly libraries?: readonly PackageDependency[];
  readonly defaults?: Defaults;
  readonly format: typeof ASHFOX_WORKSPACE_FORMAT;
  readonly version: typeof ASHFOX_WORKSPACE_VERSION;
  readonly name: string;
  readonly packages: readonly WorkspacePackage[];
  readonly include: readonly string[];
  readonly ignore: readonly string[];
  readonly build: { readonly directory: string };
  readonly exports: readonly DirectoryExport[];
  readonly packs?: readonly DirectoryPack[];
  readonly sdk?: readonly SdkTarget[];
  readonly strictCues?: boolean;
  readonly settings?: AshfoxSettingsOverride;
}
export interface DirectoryFile {
  readonly path: string;
  readonly source: string;
}
