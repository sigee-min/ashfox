import type { Capability, WorkspacePackage } from '../workspace/contract';
import { defaultPath } from '../workspace/graph/libraries';

export type Bindings = { readonly packages?: readonly WorkspacePackage[] };
export type SourceReader = ((path: string) => string | undefined) & Bindings;
export const sourceReader = (
  files: ReadonlyMap<string, { source: string }> & Bindings,
  packages = files.packages,
): SourceReader => Object.assign((path: string) => files.get(path)?.source, { packages });

export const capabilityPath = (
  context: Bindings | SourceReader,
  key: Capability,
  requester: string,
) => defaultPath(context.packages ?? [], key, requester);

const views = ['camera', 'look'] as const;
const structure = [...views, 'terrain_surfaces', 'structure_surfaces'] as const;
const requested: Readonly<Record<string, readonly Capability[]>> = {
  model: views,
  structure,
  sound: ['sound'],
  vfx: ['vfx_textures', 'look'],
  world: [...structure, 'ambient', 'ambience', 'fixtures', 'water', 'sound'],
};

export const optionalDefault = (
  packages: readonly WorkspacePackage[],
  key: Capability,
  requester: string,
) =>
  packages.some((p) => p.manifest.defaults?.[key])
    ? defaultPath(packages, key, requester)
    : undefined;
export const defaultPaths = (
  packages: readonly WorkspacePackage[],
  kind: string,
  requester: string,
) => (requested[kind] ?? []).flatMap((key) => optionalDefault(packages, key, requester) ?? []);
