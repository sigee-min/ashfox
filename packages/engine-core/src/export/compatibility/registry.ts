import { deepFreeze } from '../../immutable';

const EXPORT_COMPATIBILITY_ENTRIES = deepFreeze([
  {
    target: 'geckolib5',
    label: 'GeckoLib 5',
    animationSupport: 'actor',
    profile: {
      id: 'minecraft.java.geckolib5',
      minecraftVersion: '26.2',
      geometryFormatVersion: '1.12.0',
      animationFormatVersion: '1.8.0',
      assetKind: 'entity',
    },
  },
  {
    target: 'java_block',
    label: 'Java block',
    animationSupport: 'none',
    profile: {
      id: 'minecraft.java_block',
      minecraftVersion: '26.2',
      resourcePackFormat: 88,
      modelKind: 'block',
      // Vanilla block/block supplies the gui/hand/ground/fixed display transforms.
      parent: 'minecraft:block/block',
    },
  },
  {
    target: 'bedrock',
    label: 'Bedrock geometry',
    animationSupport: 'actor',
    profile: {
      id: 'minecraft.bedrock',
      minecraftVersion: '26.45',
      geometryFormatVersion: '1.21.0',
      animationFormatVersion: '1.8.0',
      geometryKind: 'entity',
    },
  },
  {
    target: 'glb',
    label: 'GLB',
    animationSupport: 'scene',
    profile: {
      id: 'gltf.2',
      version: '2.0',
      container: 'glb',
      imageStorage: 'embedded',
    },
  },
  {
    target: 'gltf',
    label: 'glTF',
    animationSupport: 'scene',
    profile: {
      id: 'gltf.2',
      version: '2.0',
      container: 'gltf',
      imageStorage: 'external',
    },
  },
] as const);

export type ExportCompatibilityEntry = (typeof EXPORT_COMPATIBILITY_ENTRIES)[number];

type ExportCompatibilityTarget = ExportCompatibilityEntry['target'];

const entriesByTarget: ReadonlyMap<ExportCompatibilityTarget, ExportCompatibilityEntry> = new Map(
  EXPORT_COMPATIBILITY_ENTRIES.map((entry) => [entry.target, entry]),
);

/** Internal sealed registry projection. It is intentionally absent from the
 * package public API; callers select through the exact indexes below. */
export function registeredExportCompatibilityEntries(): readonly ExportCompatibilityEntry[] {
  if (arguments.length !== 0)
    throw new TypeError('registeredExportCompatibilityEntries expects no arguments.');
  return EXPORT_COMPATIBILITY_ENTRIES;
}

export function registeredExportCompatibilityFor<TTarget extends ExportCompatibilityTarget>(
  target: TTarget,
): Extract<ExportCompatibilityEntry, { target: TTarget }> | null {
  if (arguments.length !== 1)
    throw new TypeError('registeredExportCompatibilityFor expects exactly one target.');
  return (entriesByTarget.get(target) ?? null) as Extract<
    ExportCompatibilityEntry,
    { target: TTarget }
  > | null;
}
