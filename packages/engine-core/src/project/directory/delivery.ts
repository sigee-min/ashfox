import { JAVA_BLOCK_MODEL_OPTION_KEYS, type JavaBlockModelOptions } from '../exportInput';
import type { DeclaredAssetKind } from './previewDecl';

type TargetOptionValues = Readonly<{ namespace: string; modelPath: string }> &
  JavaBlockModelOptions;

/** Owns both the closed option keys read from configuration and their TypeScript variants. */
export const DELIVERY_FORMAT_OPTIONS = {
  png: { required: [], optional: [] },
  glb: { required: [], optional: ['modelPath'] },
  wav: { required: [], optional: [] },
  java_structure: { required: [], optional: [] },
  java_block: {
    required: ['namespace', 'modelPath'],
    optional: JAVA_BLOCK_MODEL_OPTION_KEYS,
  },
  geckolib5: { required: ['namespace', 'modelPath'], optional: [] },
  bedrock: { required: ['namespace', 'modelPath'], optional: [] },
} as const satisfies Readonly<
  Record<
    string,
    {
      required: readonly (keyof TargetOptionValues)[];
      optional: readonly (keyof TargetOptionValues)[];
    }
  >
>;

export type DeliveryFormat = keyof typeof DELIVERY_FORMAT_OPTIONS;
type RequiredOption<F extends DeliveryFormat> =
  (typeof DELIVERY_FORMAT_OPTIONS)[F]['required'][number];
type OptionalOption<F extends DeliveryFormat> =
  (typeof DELIVERY_FORMAT_OPTIONS)[F]['optional'][number];
type FormatOptions = {
  readonly [F in DeliveryFormat]: Readonly<{ format: F }> &
    Required<Pick<TargetOptionValues, RequiredOption<F>>> &
    Partial<Pick<TargetOptionValues, OptionalOption<F>>> &
    Readonly<
      Partial<
        Record<Exclude<keyof TargetOptionValues, RequiredOption<F> | OptionalOption<F>>, never>
      >
    >;
}[DeliveryFormat];

/** The single asset kind / delivery format compatibility policy. */
const FORMATS_BY_KIND = {
  model: ['glb', 'java_block', 'geckolib5', 'bedrock'],
  sprite: ['png'],
  sound: ['wav'],
  structure: ['java_structure', 'glb'],
  vfx: ['glb'],
  world: ['glb'],
} as const satisfies Readonly<Record<DeclaredAssetKind, readonly DeliveryFormat[]>>;

type FormatForKind<K extends DeclaredAssetKind> = (typeof FORMATS_BY_KIND)[K][number];

export type DeliveryTargetOptions<K extends DeclaredAssetKind = DeclaredAssetKind> = FormatOptions &
  Readonly<{ format: FormatForKind<K> }>;

export const isDeliveryFormat = (value: unknown): value is DeliveryFormat =>
  typeof value === 'string' && Object.hasOwn(DELIVERY_FORMAT_OPTIONS, value);

export const supportsDeliveryOption = (
  format: DeliveryFormat,
  key: keyof TargetOptionValues,
): boolean => {
  const { required, optional } = DELIVERY_FORMAT_OPTIONS[format];
  return required.some((option) => option === key) || optional.some((option) => option === key);
};

export const supportsDeliveryFormat = (kind: DeclaredAssetKind, format: unknown): boolean =>
  FORMATS_BY_KIND[kind].some((supported) => supported === format);
