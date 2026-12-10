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

/** Reads a required virtual SDK library file for `target` and `major` from `ASHFOX_SDK_LIBRARY`. */
export const readSdkLibraryFile = <T extends SdkTarget>(
  target: T,
  major: SdkMajor<T>,
  relativePath: string,
): string => {
  const normalized = relativePath.replace(/^\/+/, '');
  const key = `${target}/${major}/${normalized}`;
  const source = readEmbeddedSdkLibrary()[key];
  if (typeof source !== 'string') {
    throw new Error(`Missing SDK library file "${key}" in ASHFOX_SDK_LIBRARY.`);
  }
  return source;
};

/** Reads a host-neutral `library/sdk/spec/` module that generators project into every engine SDK. */
export const readSdkSpecFile = (relativePath: string): string => {
  const key = `spec/${relativePath.replace(/^\/+/, '')}`;
  const source = readEmbeddedSdkLibrary()[key];
  if (typeof source !== 'string') {
    throw new Error(`Missing SDK spec file "${key}" in ASHFOX_SDK_LIBRARY.`);
  }
  return source;
};
