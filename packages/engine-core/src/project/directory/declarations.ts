import { suggestionText } from '@ashfox/internal-contracts';
import { expectTok, failDecl, readScalarToken } from './declTokens';
import type { ProgramToken } from '../program/syntax/lex';
import type {
  AshfoxBareStmt,
  AshfoxBlock,
  AshfoxExpr,
  AshfoxStatement,
} from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
import type { SourceSpan } from '../source/contract';
import {
  validateSinglePreview,
  type DeclaredAssetKind,
  type DeclaredPreviewSpec,
  type RawDeclaredPreview,
} from './previewDecl';
import {
  isDeliveryFormat,
  supportsDeliveryOption,
  supportsDeliveryFormat,
  type DeliveryFormat,
  type DeliveryTargetOptions,
} from './delivery';

/** Source declarations may omit Minecraft options; workspace exports resolve their defaults. */
export type DeclaredOutputSpec = {
  readonly [F in DeliveryFormat]: Readonly<{
    format: F;
    dataVersion?: F extends 'java_structure' ? number : never;
  }> &
    Partial<Pick<Extract<DeliveryTargetOptions, { format: F }>, 'namespace' | 'modelPath'>> &
    Readonly<
      Partial<
        Record<Exclude<keyof DeliveryTargetOptions, 'format' | 'namespace' | 'modelPath'>, never>
      >
    >;
}[DeliveryFormat];

export interface AssetDeclarations {
  readonly outputs: readonly DeclaredOutputSpec[];
  readonly previews: readonly DeclaredPreviewSpec[];
}

export const previewRequestFailure = (
  declarations: AssetDeclarations,
  name: string,
  spec: DeclaredPreviewSpec | undefined,
  world: boolean,
  cameraOverride: boolean,
) => {
  if (!spec && name !== 'default') {
    const declared = ['default', ...declarations.previews.map((p) => p.name)];
    return {
      code: 'observe.view',
      message: `Unknown preview view: ${name}.${suggestionText(name, declared)} Declared views: ${declared.join(', ')}`,
    };
  }
  if (cameraOverride && (!world || spec?.camera === 'top'))
    return { code: 'observe.option', message: 'Camera overrides require a 3D world preview' };
  return undefined;
};

export interface RawDeclaredOutput {
  readonly format: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

const DEFAULT_OUTPUTS_BY_KIND = {
  model: [{ format: 'glb' }],
  sprite: [{ format: 'png' }],
  sound: [{ format: 'wav' }],
  structure: [{ format: 'java_structure' }, { format: 'glb' }],
  vfx: [{ format: 'glb' }],
  world: [{ format: 'glb' }],
} as const satisfies {
  readonly [K in DeclaredAssetKind]: readonly Extract<
    DeclaredOutputSpec,
    { format: DeliveryTargetOptions<K>['format'] }
  >[];
};

const collectOutputAttribute = (
  attributes: Record<string, unknown>,
  key: string,
  value: unknown,
  file: string,
  span: SourceSpan,
): void => {
  if (Object.hasOwn(attributes, key)) {
    failDecl(file, `Duplicate output attribute "${key}"`, span);
  }
  // Treat every identifier as an own data key, including "__proto__".
  Object.defineProperty(attributes, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const parseOutputsListTokens = (
  tokens: readonly ProgramToken[],
  startIndex: number,
  file: string,
): { readonly outputs: readonly RawDeclaredOutput[]; readonly nextIndex: number } => {
  let i = expectTok(tokens, startIndex, '=', file);
  i = expectTok(tokens, i, '[', file);
  const outputs: RawDeclaredOutput[] = [];
  while (tokens[i] && tokens[i]!.value !== ']') {
    const fmtTok = tokens[i];
    if (fmtTok?.kind !== 'identifier') failDecl(file, 'Expected output format name');
    outputs.push({ format: fmtTok.value, attributes: {} });
    i += 1;
    if (tokens[i]?.value === ',') i += 1;
    else break;
  }
  i = expectTok(tokens, i, ']', file);
  i = expectTok(tokens, i, ';', file);
  return { outputs, nextIndex: i };
};

const parseOutputsBlockTokens = (
  tokens: readonly ProgramToken[],
  startIndex: number,
  file: string,
): { readonly outputs: readonly RawDeclaredOutput[]; readonly nextIndex: number } => {
  let i = expectTok(tokens, startIndex, '{', file);
  const outputs: RawDeclaredOutput[] = [];
  while (tokens[i] && tokens[i]!.value !== '}') {
    const fmtTok = tokens[i];
    if (fmtTok?.kind !== 'identifier') failDecl(file, 'Expected output format name');
    i += 1;
    const attributes: Record<string, unknown> = {};
    while (tokens[i] && tokens[i]!.value !== ';') {
      const keyTok = tokens[i];
      if (keyTok?.kind !== 'identifier') failDecl(file, 'Expected output attribute name');
      i = expectTok(tokens, i + 1, '=', file);
      const scalar = readScalarToken(tokens, i, file);
      collectOutputAttribute(attributes, keyTok.value, scalar.value, file, keyTok.span);
      i = scalar.nextIndex;
    }
    i = expectTok(tokens, i, ';', file);
    outputs.push({ format: fmtTok.value, attributes });
  }
  i = expectTok(tokens, i, '}', file);
  return { outputs, nextIndex: i };
};

/** Parses `outputs = [format, ...];` or `outputs { format [key = val]*; }` from a token stream. */
export const parseOutputsTokens = (
  tokens: readonly ProgramToken[],
  startIndex: number,
  file: string,
): { readonly outputs: readonly RawDeclaredOutput[]; readonly nextIndex: number } =>
  tokens[startIndex]?.value === '='
    ? parseOutputsListTokens(tokens, startIndex, file)
    : parseOutputsBlockTokens(tokens, startIndex, file);

const readNamespaceAttr = (
  format: DeliveryFormat,
  attributes: RawDeclaredOutput['attributes'],
  file: string,
): string | undefined => {
  if (!Object.hasOwn(attributes, 'namespace')) return undefined;
  const val = attributes.namespace;
  if (!supportsDeliveryOption(format, 'namespace')) {
    failDecl(file, 'namespace requires Minecraft model format');
  }
  if (typeof val !== 'string' || !val.length) failDecl(file, 'namespace must be nonempty string');
  return val;
};

const readModelPathAttr = (
  format: DeliveryFormat,
  attributes: RawDeclaredOutput['attributes'],
  file: string,
): string | undefined => {
  if (!Object.hasOwn(attributes, 'path')) return undefined;
  const val = attributes.path;
  if (!supportsDeliveryOption(format, 'modelPath')) {
    failDecl(file, 'path is not supported for ' + format);
  }
  if (typeof val !== 'string' || !val.length) failDecl(file, 'path must be nonempty string');
  return val;
};

const versionOption = (
  { format, attributes }: RawDeclaredOutput,
  file: string,
): number | undefined => {
  if (!Object.hasOwn(attributes, 'data_version')) return;
  const version = attributes.data_version;
  if (format !== 'java_structure') failDecl(file, 'data_version requires java_structure');
  if (typeof version !== 'number' || !Number.isSafeInteger(version))
    failDecl(file, 'Expected integer data_version');
  return version;
};

export const javaDataVersion = (outputs: readonly RawDeclaredOutput[], file: string) => {
  let version: number | undefined;
  for (const output of outputs) {
    const value = versionOption(output, file);
    if (value === undefined) continue;
    if (version !== undefined) failDecl(file, 'Duplicate java_structure data_version');
    version = value;
  }
  return version;
};

const validateSingleOutput = (
  kind: DeclaredAssetKind,
  raw: RawDeclaredOutput,
  seen: Set<string>,
  file: string,
): DeclaredOutputSpec => {
  if (!isDeliveryFormat(raw.format)) {
    failDecl(file, `Unknown output format "${raw.format}"`);
  }
  const format = raw.format;
  if (!supportsDeliveryFormat(kind, format)) {
    failDecl(file, `Output format "${format}" does not match ${kind} asset`);
  }
  if (seen.has(format)) failDecl(file, `Duplicate output format "${format}"`);
  seen.add(format);
  for (const attrKey of Object.keys(raw.attributes)) {
    if (!['namespace', 'path', 'data_version'].includes(attrKey)) {
      failDecl(file, `Unknown output attribute "${attrKey}"`);
    }
  }
  const dataVersion = versionOption(raw, file);
  const namespace = readNamespaceAttr(format, raw.attributes, file);
  const modelPath = readModelPathAttr(format, raw.attributes, file);
  return Object.freeze({
    format,
    ...(dataVersion !== undefined ? { dataVersion } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(modelPath !== undefined ? { modelPath } : {}),
  }) as DeclaredOutputSpec;
};

const defaultOutputsForKind = (kind: DeclaredAssetKind): readonly DeclaredOutputSpec[] =>
  DEFAULT_OUTPUTS_BY_KIND[kind];

export const validateAssetDeclarations = (
  kind: DeclaredAssetKind,
  rawOutputs: readonly RawDeclaredOutput[],
  rawPreviews: readonly RawDeclaredPreview[],
  file: string,
  resolveLook?: (id: string) => unknown,
): AssetDeclarations => {
  const seenOutputs = new Set<string>();
  const outputs = rawOutputs.map((entry) => validateSingleOutput(kind, entry, seenOutputs, file));
  const seenPreviews = new Set<string>();
  const previews = rawPreviews.map((entry) =>
    validateSinglePreview(kind, entry, seenPreviews, file, resolveLook),
  );
  return Object.freeze({
    outputs: Object.freeze(outputs.length > 0 ? outputs : defaultOutputsForKind(kind)),
    previews: Object.freeze(previews),
  });
};

const lowerBareOutputStmt = (stmt: AshfoxBareStmt, file: string): RawDeclaredOutput => {
  const attributes: Record<string, unknown> = {};
  for (let i = 0; i < stmt.items.length; i += 3) {
    const keyItem = stmt.items[i];
    const eqItem = stmt.items[i + 1];
    const valItem = stmt.items[i + 2];
    if (
      keyItem?.kind !== 'expr' ||
      keyItem.value.kind !== 'path' ||
      eqItem?.kind !== 'symbol' ||
      eqItem.value !== '=' ||
      valItem?.kind !== 'expr'
    ) {
      failDecl(file, 'Expected output attribute assignment');
    }
    const decoded = ashfoxScalarExprValue(valItem.value);
    if (!decoded.ok) failDecl(file, `Unexpected declaration expression "${decoded.kind}"`);
    collectOutputAttribute(
      attributes,
      keyItem.value.value,
      decoded.value,
      file,
      keyItem.value.span,
    );
  }
  return { format: stmt.stmtKind, attributes };
};

const lowerOutputsFromBlock = (block: AshfoxBlock, file: string): readonly RawDeclaredOutput[] =>
  block.statements.map((stmt) => {
    if (stmt.kind !== 'bare' || stmt.block !== null) {
      return failDecl(file, 'Expected output format statement inside outputs');
    }
    return lowerBareOutputStmt(stmt, file);
  });

const lowerOutputsFromList = (expr: AshfoxExpr, file: string): readonly RawDeclaredOutput[] => {
  if (expr.kind !== 'list') return failDecl(file, 'outputs must be a list of format names');
  return expr.elements.map((elem) => {
    if (elem.kind !== 'path') return failDecl(file, 'Expected output format name');
    return { format: elem.value, attributes: {} };
  });
};

/** Lowers an `outputs` assignment or block statement, returning `null` for non-`outputs` statements. */
export const lowerOutputsStmt = (
  stmt: AshfoxStatement,
  file: string,
): readonly RawDeclaredOutput[] | null => {
  if (stmt.kind === 'assign' && stmt.path === 'outputs') {
    if (stmt.easing !== null) failDecl(file, 'Unexpected easing on outputs');
    return lowerOutputsFromList(stmt.value, file);
  }
  if (stmt.kind === 'named-block' && stmt.blockKind === 'outputs') {
    if (stmt.name !== null || stmt.typeRef || stmt.implementsRef || stmt.forRef) {
      failDecl(file, 'Unexpected outputs header clause');
    }
    return lowerOutputsFromBlock(stmt.block, file);
  }
  return null;
};
