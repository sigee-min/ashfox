import {
  EXPORT_PRESETS,
  isExportModelPathValid,
  isExportNamespaceValid,
  type ExportPreset,
} from '../model/exportFormat';

type MinecraftActorPreset = Exclude<ExportPreset, 'glb' | 'gltf' | 'java_block'>;

/** Optional Java block model fields; absent values take the registry defaults. */
export type JavaBlockModelOptions = Readonly<{
  parent?: string;
  guiLight?: 'front' | 'side';
  ambientOcclusion?: boolean;
}>;

export const JAVA_BLOCK_MODEL_OPTION_KEYS = Object.freeze([
  'parent',
  'guiLight',
  'ambientOcclusion',
] as const);

/** The single picker for Java block model options: copies only the defined fields. */
export const javaBlockModelOptions = (source: JavaBlockModelOptions): JavaBlockModelOptions => ({
  ...(source.parent !== undefined ? { parent: source.parent } : {}),
  ...(source.guiLight !== undefined ? { guiLight: source.guiLight } : {}),
  ...(source.ambientOcclusion !== undefined ? { ambientOcclusion: source.ambientOcclusion } : {}),
});

const JAVA_MODEL_PARENT = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

export type ExportAdapterInput =
  | Readonly<{
      target: MinecraftActorPreset;
      namespace: string;
      modelPath: string;
    }>
  | (Readonly<{
      target: 'java_block';
      namespace: string;
      modelPath: string;
    }> &
      JavaBlockModelOptions)
  | Readonly<{
      target: 'glb' | 'gltf';
      modelPath: string;
    }>;

export class ExportAdapterInputError extends TypeError {
  readonly code = 'export.adapter_input_invalid' as const;

  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = 'ExportAdapterInputError';
  }
}

const fail = (path: string, message: string): never => {
  throw new ExportAdapterInputError(path, message);
};

const dataValue = (value: object, key: string): unknown => {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, key);
  } catch {
    return fail(`exportAdapter.${key}`, 'Field descriptor could not be read.');
  }
  if (descriptor === undefined) return fail(`exportAdapter.${key}`, 'Required field is missing.');
  if (!descriptor.enumerable || !('value' in descriptor)) {
    return fail(`exportAdapter.${key}`, 'Field must be an enumerable own data property.');
  }
  return descriptor.value;
};

const exactKeys = (
  value: object,
  expected: readonly string[],
  optional: readonly string[] = [],
): void => {
  let keys: readonly PropertyKey[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return fail('exportAdapter', 'Input own keys could not be read.');
  }
  const expectedSet = new Set([...expected, ...optional]);
  for (const key of keys) {
    if (typeof key !== 'string') return fail('exportAdapter', 'Symbol fields are not allowed.');
    if (!expectedSet.has(key))
      return fail(`exportAdapter.${key}`, 'Unknown field is not part of the current contract.');
  }
  for (const key of expected)
    if (!keys.includes(key)) {
      fail(`exportAdapter.${key}`, 'Required field is missing.');
    }
};

const canonicalText = (value: unknown, path: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    return fail(path, 'Value must be non-empty canonical text.');
  }
  return value;
};

export function readExportAdapterInput(value: unknown): ExportAdapterInput {
  if (arguments.length !== 1)
    throw new TypeError('readExportAdapterInput expects exactly one input.');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('exportAdapter', 'Input must be a closed plain object.');
  }
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value);
  } catch {
    return fail('exportAdapter', 'Input prototype could not be read.');
  }
  if (prototype !== Object.prototype && prototype !== null)
    return fail('exportAdapter', 'Custom prototypes are not allowed.');

  const target = dataValue(value, 'target');
  if (typeof target !== 'string' || !EXPORT_PRESETS.includes(target as ExportPreset))
    return fail('exportAdapter.target', 'Unknown export target.');
  const preset = target as ExportPreset;
  const minecraft = preset !== 'glb' && preset !== 'gltf';
  exactKeys(
    value,
    minecraft ? ['target', 'namespace', 'modelPath'] : ['target', 'modelPath'],
    preset === 'java_block' ? JAVA_BLOCK_MODEL_OPTION_KEYS : [],
  );

  const modelPath = canonicalText(dataValue(value, 'modelPath'), 'exportAdapter.modelPath');
  if (!isExportModelPathValid(preset, modelPath))
    return fail('exportAdapter.modelPath', modelPathRule(preset));
  if (!minecraft) return Object.freeze({ target: preset, modelPath }) as ExportAdapterInput;

  const namespace = canonicalText(dataValue(value, 'namespace'), 'exportAdapter.namespace');
  if (!isExportNamespaceValid(preset, namespace))
    return fail('exportAdapter.namespace', 'Value is not a valid Minecraft namespace.');
  const options = preset === 'java_block' ? readJavaBlockModelOptions(value) : {};
  return Object.freeze({ target: preset, namespace, modelPath, ...options }) as ExportAdapterInput;
}

const modelPathRule = (preset: ExportPreset): string =>
  preset === 'java_block'
    ? 'Value must be a block id path without a block/ or item/ prefix; the exporter adds the model folder.'
    : 'Value must be a safe extensionless relative path.';

const optionalDataValue = (value: object, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(value, key) ? dataValue(value, key) : undefined;

const readJavaBlockModelOptions = (value: object): JavaBlockModelOptions => {
  const parent = optionalDataValue(value, 'parent');
  const guiLight = optionalDataValue(value, 'guiLight');
  const ambientOcclusion = optionalDataValue(value, 'ambientOcclusion');
  if (parent !== undefined && (typeof parent !== 'string' || !JAVA_MODEL_PARENT.test(parent)))
    fail(
      'exportAdapter.parent',
      'Value must be a namespaced model id such as minecraft:block/block.',
    );
  if (guiLight !== undefined && guiLight !== 'front' && guiLight !== 'side')
    fail('exportAdapter.guiLight', 'Value must be front or side.');
  if (ambientOcclusion !== undefined && typeof ambientOcclusion !== 'boolean')
    fail('exportAdapter.ambientOcclusion', 'Value must be a boolean.');
  return javaBlockModelOptions({ parent, guiLight, ambientOcclusion } as JavaBlockModelOptions);
};
