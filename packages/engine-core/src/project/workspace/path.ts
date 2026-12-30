import { utf8ContractByteLength } from '@ashfox/internal-contracts';

/** Shared maximum for workspace source, directory glob and delivery paths (UTF-16 code units). */
export const MAX_PATH_CODE_UNITS = 240;

type PathPolicy = 'source' | 'glob' | 'delivery';

type WorkspacePathErrorCode =
  | 'workspace.path.type'
  | 'workspace.path.empty'
  | 'workspace.path.utf16'
  | 'workspace.path.nfc'
  | 'workspace.path.length'
  | 'workspace.path.absolute'
  | 'workspace.path.separator'
  | 'workspace.path.segment'
  | 'workspace.path.control'
  | 'workspace.path.whitespace';

class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = 'WorkspacePathError';
    this.code = code;
  }
}

class WorkspaceTextError extends Error {
  readonly code: 'workspace.source.type' | 'workspace.source.utf16' | 'workspace.source.bom';

  constructor(
    code: 'workspace.source.type' | 'workspace.source.utf16' | 'workspace.source.bom',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceTextError';
    this.code = code;
  }
}

const isWellFormedUtf16 = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
};

export const assertWellFormedSourceText = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw new WorkspaceTextError('workspace.source.type', 'Workspace source must be a string.');
  }
  if (!isWellFormedUtf16(value)) {
    throw new WorkspaceTextError(
      'workspace.source.utf16',
      'Workspace source contains an unpaired UTF-16 surrogate.',
    );
  }
  if (value.startsWith('\uFEFF')) {
    throw new WorkspaceTextError(
      'workspace.source.bom',
      'Workspace source must be UTF-8 text without a leading BOM.',
    );
  }
  return value;
};

/**
 * The one canonical newline form of authored source text. Every host reader applies it once,
 * before hashing or parsing, so CRLF (Windows autocrlf) and LF checkouts compile identically.
 */
export const canonicalSourceNewlines = (text: string): string =>
  text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;

// The common path grammar is portable and literal. Globs admit only * and ? as
// metacharacters; authored paths additionally exclude ASCII spaces, edge whitespace
// and URL characters. Delivery names may contain internal spaces, # and %.
const POLICY_FORBIDDEN: Readonly<Record<PathPolicy, RegExp>> = {
  source: /[ *?#%]/u,
  glob: /[ #%]/u,
  delivery: /[*?]/u,
};

const hasForbiddenPathCharacter = (value: string, policy: PathPolicy): boolean =>
  /[\x00-\x1f\x7f\\:\[\]{}]/u.test(value) ||
  POLICY_FORBIDDEN[policy].test(value) ||
  (policy === 'glob' && value.startsWith('!'));

const isPortableComponent = (part: string): boolean =>
  part !== '' &&
  part !== '.' &&
  part !== '..' &&
  !/[. ]$/u.test(part) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part);

const checkPathLengthAndEncoding = (value: string, maxCodeUnits: number): void => {
  // Bound work before scanning or normalizing untrusted path text.
  if (value.length > maxCodeUnits) {
    throw new WorkspacePathError(
      'workspace.path.length',
      `Logical paths may contain at most ${maxCodeUnits} code units.`,
    );
  }
  if (!isWellFormedUtf16(value)) {
    throw new WorkspacePathError(
      'workspace.path.utf16',
      'Logical paths must not contain unpaired UTF-16 surrogates.',
    );
  }
  if (value.normalize('NFC') !== value) {
    throw new WorkspacePathError(
      'workspace.path.nfc',
      'Logical paths must already be NFC-normalized.',
    );
  }
};

const checkPathStructure = (value: string, policy: PathPolicy): void => {
  if (value.startsWith('/') || value.endsWith('/')) {
    throw new WorkspacePathError(
      'workspace.path.absolute',
      'Logical paths must be relative and must not end with a slash.',
    );
  }
  if (value.includes('//')) {
    throw new WorkspacePathError(
      'workspace.path.separator',
      'Logical paths must not contain repeated separators.',
    );
  }
  const whitespace = policy !== 'delivery' && value.trim() !== value;
  if (hasForbiddenPathCharacter(value, policy) || whitespace) {
    throw new WorkspacePathError(
      whitespace ? 'workspace.path.whitespace' : 'workspace.path.control',
      'Logical paths contain a forbidden control, separator, or URL character.',
    );
  }
  const segments = value.split('/');
  if (segments.some((segment) => !isPortableComponent(segment))) {
    throw new WorkspacePathError(
      'workspace.path.segment',
      'Logical paths must use nonempty, portable relative segments.',
    );
  }
};

const validatePath = (
  value: unknown,
  options: {
    readonly allowEmpty: boolean;
    readonly maxCodeUnits: number;
    readonly policy: PathPolicy;
  },
): string => {
  if (typeof value !== 'string') {
    throw new WorkspacePathError('workspace.path.type', 'Logical paths must be strings.');
  }
  if (value.length === 0) {
    if (options.allowEmpty) return value;
    throw new WorkspacePathError('workspace.path.empty', 'Logical paths must not be empty.');
  }
  checkPathLengthAndEncoding(value, options.maxCodeUnits);
  checkPathStructure(value, options.policy);
  return value;
};

export const normalizeLogicalPath = (value: string, maxCodeUnits = MAX_PATH_CODE_UNITS): string =>
  validatePath(value, { allowEmpty: false, maxCodeUnits, policy: 'source' });

/** Package roots may be the workspace root, while source paths may not. */
export const normalizePackageRoot = (value: string, maxCodeUnits = MAX_PATH_CODE_UNITS): string =>
  validatePath(value, { allowEmpty: true, maxCodeUnits, policy: 'source' });

const acceptsPath = (value: unknown, policy: PathPolicy): value is string => {
  try {
    validatePath(value, { allowEmpty: false, maxCodeUnits: MAX_PATH_CODE_UNITS, policy });
    return true;
  } catch (error) {
    if (error instanceof WorkspacePathError) return false;
    throw error;
  }
};

export const isSourcePath = (value: unknown): value is string => acceptsPath(value, 'source');

export const isSourceGlob = (value: unknown): value is string => acceptsPath(value, 'glob');

export const isDeliveryPath = (value: unknown): value is string => acceptsPath(value, 'delivery');

export const joinLogicalPath = (
  root: string,
  relative: string,
  maxCodeUnits = MAX_PATH_CODE_UNITS,
): string =>
  normalizeLogicalPath(root.length === 0 ? relative : `${root}/${relative}`, maxCodeUnits);

/** Applies the segments of a relative specifier to the directory of its importer; undefined escapes the root. */
export const joinRelativePath = (importer: string, specifier: string): string | undefined => {
  const base = importer.split('/').slice(0, -1);
  for (const segment of specifier.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') base.push(segment);
    else if (base.pop() === undefined) return undefined;
  }
  return base.join('/');
};

export const assertUniqueLogicalPaths = (paths: readonly string[]): void => {
  const exact = new Set<string>();
  const folded = new Map<string, string>();
  for (const path of paths) {
    if (exact.has(path)) {
      throw new WorkspacePathError('workspace.path.segment', `Duplicate logical path: ${path}`);
    }
    exact.add(path);
    // Logical package/source identities use ASCII case folding only. Unicode
    // paths remain NFC-strict and are never locale-folded implicitly.
    const key = path.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
    const prior = folded.get(key);
    if (prior !== undefined && prior !== path) {
      throw new WorkspacePathError(
        'workspace.path.segment',
        `Case-colliding logical paths: ${prior} and ${path}`,
      );
    }
    folded.set(key, path);
  }
};

export const sourceByteLength = (source: string): number =>
  utf8ContractByteLength(assertWellFormedSourceText(source));
