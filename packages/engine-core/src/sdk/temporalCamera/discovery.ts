import type { SdkMajor, SdkTarget } from '../contract';
import { readEmbeddedSource } from '../library';

/** Canonical Phase 2 producer directory names in frame execution order (A, B, C, D). */
const LOOK_PHASE2_MODULES = Object.freeze([
  'voxelGi',
  'sunVisibility',
  'depthSurface',
  'temporalCamera',
] as const);

type LookPhase2Module = (typeof LOOK_PHASE2_MODULES)[number];

interface DiscoveredModuleFile {
  readonly module: LookPhase2Module;
  readonly key: string;
  readonly relativePath: string;
  readonly content: string;
}

const readBundleKeys = (): readonly string[] => {
  const map =
    typeof ASHFOX_SDK_LIBRARY !== 'undefined' ? ASHFOX_SDK_LIBRARY : globalThis.ASHFOX_SDK_LIBRARY;
  if (!map || typeof map !== 'object') {
    throw new Error(
      'Missing ASHFOX_SDK_LIBRARY bundle: build with ASHFOX_SDK_LIBRARY define or load tsRegister.',
    );
  }
  return Object.keys(map);
};

const matchesExt = (key: string, extensions: readonly string[]): boolean =>
  extensions.some((ext) => key.endsWith(ext));

const discoverUnder = (
  prefixForModule: (module: LookPhase2Module) => string,
  extensions: readonly string[],
): readonly DiscoveredModuleFile[] => {
  const keys = readBundleKeys();
  const discovered: DiscoveredModuleFile[] = [];
  const seenSymbols = new Set<string>();
  for (const module of LOOK_PHASE2_MODULES) {
    const prefix = prefixForModule(module);
    const underPrefix = keys
      .filter((key) => key.startsWith(prefix))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of underPrefix) {
      if (!matchesExt(key, extensions)) {
        throw new Error(
          `Unexpected Phase 2 producer file "${key}" (expected ${extensions.join(', ')})`,
        );
      }
      const relativePath = key.slice(prefix.length);
      const content = readEmbeddedSource(key);
      if (content.trim().length === 0) {
        throw new Error(`Empty Phase 2 producer module "${key}"`);
      }
      const sym = moduleShaderSymbol(module, relativePath, `${prefix.replace(/\//gu, '_')}_`);
      if (seenSymbols.has(sym)) {
        throw new Error(`Duplicate Phase 2 producer binding "${sym}" for "${key}"`);
      }
      seenSymbols.add(sym);
      discovered.push({
        module,
        key,
        relativePath,
        content,
      });
    }
  }
  return Object.freeze(discovered);
};

/** Discovers host-neutral spec TypeScript modules under `packages/library/sdk/spec/<module>/`. */
export const discoverLookPhase2Specs = (): readonly DiscoveredModuleFile[] =>
  discoverUnder((module) => `spec/${module}/`, ['.ts']);

/** Discovers target core modules under `packages/library/sdk/<target>/core/<module>/`. */
export const discoverLookPhase2Core = (
  target: SdkTarget,
  extensions: readonly string[],
): readonly DiscoveredModuleFile[] =>
  discoverUnder((module) => `${target}/core/${module}/`, extensions);

/** Discovers target adapter shaders under `packages/library/sdk/<target>/adapters/<major>/shaders/<module>/`. */
export const discoverLookPhase2Shaders = <T extends SdkTarget>(
  target: T,
  major: SdkMajor<T>,
  extensions: readonly string[],
): readonly DiscoveredModuleFile[] =>
  discoverUnder((module) => `${target}/adapters/${major}/shaders/${module}/`, extensions);

/** Converts a discovered module shader path into a stable identifier segment. */
export const moduleShaderSymbol = (
  module: LookPhase2Module,
  relativePath: string,
  prefix: string,
): string => {
  const stem = relativePath.replace(/\.[^.]+$/u, '').replace(/[^A-Za-z0-9]+/gu, '_');
  return `${prefix}${module}_${stem}`;
};
