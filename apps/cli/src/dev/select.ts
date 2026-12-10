import * as fs from 'node:fs';
import { BuildFailure, narrowSnapshotToEntries, type Snapshot } from '@ashfox/asset-build';
import type { DevEntryRef } from '@ashfox/render-core';
import { workspaceRelativePath } from '../observe/prepare';

/** Every declared entry of the workspace in stable `package/entry` order. */
export const listDevEntries = (snapshot: Snapshot): readonly DevEntryRef[] =>
  snapshot.config.packages
    .flatMap((pkg) =>
      pkg.manifest.entries.map((entry) => ({
        id: `${pkg.name}/${entry.name}`,
        packageName: pkg.name,
        entryName: entry.name,
        file: [pkg.root, entry.path].filter(Boolean).join('/'),
      })),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const unknownEntry = (id: string, entries: readonly DevEntryRef[]): BuildFailure =>
  new BuildFailure(
    'dev.entry',
    `Unknown dev entry "${id}"`,
    2,
    undefined,
    entries.length > 0
      ? `Declared entries: ${entries.map((e) => e.id).join(', ')}`
      : 'The workspace declares no entries',
  );

/**
 * The initial selection: the entry declared at `selectedFile`, else the first declared entry.
 * A selected file that is not a declared entry fails closed instead of previewing another asset.
 */
export const initialDevEntry = (
  snapshot: Snapshot,
  entries: readonly DevEntryRef[],
  selectedFile?: string,
): string => {
  if (selectedFile) {
    const rel = workspaceRelativePath(snapshot, fs.realpathSync(selectedFile));
    const hit = entries.find((e) => e.file === rel);
    if (!hit) throw unknownEntry(rel, entries);
    return hit.id;
  }
  const first = entries[0];
  if (!first) throw unknownEntry('(none)', entries);
  return first.id;
};

/** Narrows the snapshot to the selected entry's import closure; unknown ids fail closed. */
export const narrowToDevEntry = (
  snapshot: Snapshot,
  entries: readonly DevEntryRef[],
  id: string,
): Snapshot => {
  const entry = entries.find((e) => e.id === id);
  if (!entry) throw unknownEntry(id, entries);
  const narrowed = narrowSnapshotToEntries(snapshot, [entry.file]);
  if (!narrowed) {
    const message = `Unresolved import closure for entry "${entry.file}"`;
    throw new BuildFailure('source.import', message, 1, [
      { severity: 'error', code: 'source.import', file: entry.file, message },
    ]);
  }
  return narrowed;
};
