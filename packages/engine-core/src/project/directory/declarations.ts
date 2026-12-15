import { suggestionText } from '@ashfox/internal-contracts';
import { failDecl } from './declTokens';

import type { AshfoxStatement } from '../program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../program/syntax/blockLowering';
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

const stringOption = (
  key: 'namespace' | 'path',
  format: DeliveryFormat,
  attributes: RawDeclaredOutput['attributes'],
  file: string,
) => {
  if (!Object.hasOwn(attributes, key)) return;
  const namespace = key === 'namespace';
  if (!supportsDeliveryOption(format, namespace ? 'namespace' : 'modelPath'))
    failDecl(
      file,
      namespace
        ? 'namespace requires Minecraft model format'
        : 'path is not supported for ' + format,
    );
  const value = attributes[key];
  if (typeof value !== 'string' || !value.length) failDecl(file, key + ' must be nonempty string');
  return value;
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
  const namespace = stringOption('namespace', format, raw.attributes, file);
  const modelPath = stringOption('path', format, raw.attributes, file);
  return Object.freeze({
    format,
    ...(dataVersion !== undefined ? { dataVersion } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(modelPath !== undefined ? { modelPath } : {}),
  }) as DeclaredOutputSpec;
};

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
    outputs: Object.freeze(outputs.length > 0 ? outputs : DEFAULT_OUTPUTS_BY_KIND[kind]),
    previews: Object.freeze(previews),
  });
};

const lowerBareOutputStmt = (stmt: AshfoxStatement, file: string): RawDeclaredOutput => {
  if (stmt.kind !== 'bare') failDecl(file, 'Expected output format statement inside outputs');
  const attributes = new Map<string, unknown>();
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
    const { value: key, span } = keyItem.value;
    if (attributes.has(key)) failDecl(file, `Duplicate output attribute "${key}"`, span);
    attributes.set(key, decoded.value);
  }
  return { format: stmt.stmtKind, attributes: Object.fromEntries(attributes) };
};

/** Lowers an `outputs` assignment or block statement, returning `null` for non-`outputs` statements. */
export const lowerOutputsStmt = (
  stmt: AshfoxStatement,
  file: string,
): readonly RawDeclaredOutput[] | null => {
  if (stmt.kind === 'assign' && stmt.path === 'outputs') {
    if (stmt.easing !== null) failDecl(file, 'Unexpected easing on outputs');
    if (stmt.value.kind !== 'list') failDecl(file, 'outputs must be a list of format names');
    return stmt.value.elements.map((elem) => {
      if (elem.kind !== 'path') failDecl(file, 'Expected output format name');
      return { format: elem.value, attributes: {} };
    });
  }
  if (stmt.kind === 'named-block' && stmt.blockKind === 'outputs') {
    if (stmt.name !== null || stmt.typeRef) {
      failDecl(file, 'Unexpected outputs header clause');
    }
    return stmt.block.statements.map((entry) => lowerBareOutputStmt(entry, file));
  }
  return null;
};
