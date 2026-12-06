import { registeredExportCompatibilityFor, type ExportCompatibilityEntry } from './registry';
import type { ExportPreset } from './contract';

export function exportCompatibilityFor<TTarget extends ExportPreset>(
  target: TTarget,
): Extract<ExportCompatibilityEntry, { target: TTarget }> | null {
  if (arguments.length !== 1)
    throw new TypeError('exportCompatibilityFor expects exactly one target.');
  return registeredExportCompatibilityFor(target);
}

/** The export profile is the single authority for the Java resource-pack
 * format a bundled model requires. Only java_block models are bound to a pack
 * format; GeckoLib geometry and animation files carry their own
 * format_version and impose none, so they return null. */
export const requiredJavaResourcePackFormat = (
  target: ExportPreset,
): readonly [number, number] | null => {
  const profile = registeredExportCompatibilityFor(target)?.profile;
  return profile && 'resourcePackFormat' in profile ? [profile.resourcePackFormat, 0] : null;
};
