import {
  registeredExportCompatibilityEntries,
  registeredExportCompatibilityFor,
  type ExportCompatibilityEntry,
} from './registry';
import type { ExportCompatibilityOption, ExportPreset } from './contract';
import { EXPORT_PRESETS } from '../../model/exportFormat';
import { exportTargetDescriptorForPreset } from './target';

const compatibilityEntries = registeredExportCompatibilityEntries();

export function exportCompatibilityOptions(
  target?: ExportPreset,
): readonly ExportCompatibilityOption[] {
  if (arguments.length > 1)
    throw new TypeError('exportCompatibilityOptions accepts at most one target.');
  if (target !== undefined && !EXPORT_PRESETS.includes(target))
    throw new TypeError('exportCompatibilityOptions received an unknown target.');
  return Object.freeze(
    compatibilityEntries
      .filter((entry) => target === undefined || entry.target === target)
      .map((entry) => {
        const descriptor = exportTargetDescriptorForPreset(entry.target);
        return Object.freeze({
          target: entry.target,
          label: entry.label,
          targetVersion: descriptor.target.version,
          namespaceRequired: descriptor.namespaceRequired,
          animationSupport: entry.animationSupport,
        });
      }),
  );
}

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
