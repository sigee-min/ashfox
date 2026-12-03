import { BuildFailure } from '../../bundle/contract';

export const fail = (message: string): never => {
  throw new BuildFailure('output.integrity', 'Game manifest: ' + message, 3);
};

export const finite = (v: unknown, positive: boolean): boolean =>
  typeof v === 'number' && Number.isFinite(v) && (positive ? v > 0 : v >= 0);

export const validateRequiredExtensions = (value: unknown): void => {
  if (!Array.isArray(value) || value.some((e) => typeof e !== 'string' || !e))
    fail('Invalid glTF extensions');
};

type Reference = (path: unknown, extension: string) => void;

export const VFX_ASSET_FIELDS: readonly string[] = [
  'model',
  'vfxSpec',
  'coordinateSystem',
  'requiredExtensions',
  'loop',
  'durationSeconds',
];

export const WORLD_ASSET_FIELDS: readonly string[] = [
  'meta',
  'coordinateSystem',
  'size',
  'chunkSize',
  'chunkCount',
];

export const validateVfxAsset = (a: Record<string, unknown>, reference: Reference): void => {
  reference(a.model, '.glb');
  reference(a.vfxSpec, '.vfx.json');
  validateRequiredExtensions(a.requiredExtensions);
  if (
    a.coordinateSystem !== 'gltf2' ||
    (a.loop !== 'once' && a.loop !== 'loop') ||
    !finite(a.durationSeconds, true)
  )
    fail('Invalid VFX metadata');
};

/** A world references its sidecars through the `.world.json`, so they must share its directory. */
export const validateWorldAsset = (
  a: Record<string, unknown>,
  reference: Reference,
  paths: ReadonlyMap<string, number>,
): void => {
  reference(a.meta, '.world.json');
  const root = String(a.meta).slice(0, String(a.meta).lastIndexOf('/') + 1);
  for (const filePath of paths.keys()) {
    if (filePath === a.meta) continue;
    if (!filePath.startsWith(root)) fail('World sidecar outside the world directory');
    reference(filePath, '');
  }
  if (
    a.coordinateSystem !== 'gltf2' ||
    !finite(a.size, true) ||
    !finite(a.chunkSize, true) ||
    !Number.isSafeInteger(a.chunkCount) ||
    !finite(a.chunkCount, true)
  )
    fail('Invalid world metadata');
};
