import type { DirectoryPack } from './pack';
import type { JavaBlockModelOptions } from '../exportInput';
import type { SdkTarget } from '../../sdk/contract';
import type { AshfoxSettingsOverride } from '../../settings/contract';
import type { WorkspacePackage, WorkspaceEntrySelector } from '../workspace';
export type DirectoryExport = Readonly<{
  name: string;
  entry: WorkspaceEntrySelector;
  directory: string;
}> &
  (
    | Readonly<{ format: 'png' | 'wav' | 'java_structure' }>
    | Readonly<{ format: 'glb' | 'gltf'; encoding?: 'portable' | 'optimized'; modelPath?: string }>
    | Readonly<{
        format: 'geckolib5' | 'bedrock';
        namespace: string;
        modelPath: string;
      }>
    | (Readonly<{
        format: 'java_block';
        namespace: string;
        modelPath: string;
      }> &
        JavaBlockModelOptions)
  );
/** Root configuration only. Sources are sibling files; products are never input. */
export interface DirectoryWorkspace {
  readonly format: 'ashfox-workspace';
  readonly version: 2;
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
