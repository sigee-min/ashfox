import {
  EXPORT_TARGET_DEFINITIONS,
  type ExportPreset,
  type ExportTargetDefinition,
} from '../../model/exportFormat';

export type ExportCompatibilityEntry = ExportTargetDefinition;
export type { ExportPreset };

const entriesByTarget: ReadonlyMap<ExportPreset, ExportCompatibilityEntry> = new Map(
  EXPORT_TARGET_DEFINITIONS.map((entry) => [entry.target, entry]),
);

/** Internal sealed registry projection. It is intentionally absent from the
 * package public API; callers select through the exact indexes below. */
export function registeredExportCompatibilityEntries(): readonly ExportCompatibilityEntry[] {
  if (arguments.length !== 0)
    throw new TypeError('registeredExportCompatibilityEntries expects no arguments.');
  return EXPORT_TARGET_DEFINITIONS;
}

export function registeredExportCompatibilityFor<TTarget extends ExportPreset>(
  target: TTarget,
): Extract<ExportCompatibilityEntry, { target: TTarget }> | null {
  if (arguments.length !== 1)
    throw new TypeError('registeredExportCompatibilityFor expects exactly one target.');
  return (entriesByTarget.get(target) ?? null) as Extract<
    ExportCompatibilityEntry,
    { target: TTarget }
  > | null;
}
