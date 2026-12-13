import type { SdkMajor, SdkTarget } from './contract';

declare global {
  // Optional compile-time or test-time embedded SDK file map keyed by "<target>/<major>/<relative>".
  var ASHFOX_SDK_LIBRARY: Readonly<Record<string, string>> | undefined;
}

const readEmbeddedSdkLibrary = (): Readonly<Record<string, string>> => {
  const map =
    typeof ASHFOX_SDK_LIBRARY !== 'undefined' ? ASHFOX_SDK_LIBRARY : globalThis.ASHFOX_SDK_LIBRARY;
  if (!map || typeof map !== 'object') {
    throw new Error(
      'Missing ASHFOX_SDK_LIBRARY bundle: build with ASHFOX_SDK_LIBRARY define or load tsRegister.',
    );
  }
  return map;
};

const readSdkLibraryEntry = (key: string): string => {
  const source = readEmbeddedSdkLibrary()[key];
  if (typeof source !== 'string') {
    throw new Error(`Missing SDK library file "${key}" in ASHFOX_SDK_LIBRARY.`);
  }
  return source;
};

const normalizeRelative = (relativePath: string): string => relativePath.replace(/^\/+/, '');

/** Reads a version-agnostic Layer 2 runtime module under `packages/library/sdk/<target>/core/`. */
export const readSdkCoreFile = (target: SdkTarget, relativePath: string): string =>
  readSdkLibraryEntry(`${target}/core/${normalizeRelative(relativePath)}`);

/** Reads a Layer 3 engine-version adapter file under `packages/library/sdk/<target>/adapters/<major>/`. */
export const readSdkAdapterFile = <T extends SdkTarget>(
  target: T,
  major: SdkMajor<T>,
  relativePath: string,
): string => readSdkLibraryEntry(`${target}/adapters/${major}/${normalizeRelative(relativePath)}`);

/** Reads a host-neutral `packages/library/sdk/spec/` module that generators project into every engine SDK. */
export const readSdkSpecFile = (relativePath: string): string =>
  readSdkLibraryEntry(`spec/${normalizeRelative(relativePath)}`);

/** Reads a version-agnostic Three.js runtime module under `packages/library/sdk/three/core/`. */
export const readThreeCoreFile = (relativePath: string): string =>
  readSdkLibraryEntry(`three/core/${normalizeRelative(relativePath)}`);

/** Reads a Three.js revision bridge file under `packages/library/sdk/three/adapters/<major>/`. */
export const readThreeAdapterFile = (major: SdkMajor<'three'>, relativePath: string): string =>
  readSdkLibraryEntry(`three/adapters/${major}/${normalizeRelative(relativePath)}`);
