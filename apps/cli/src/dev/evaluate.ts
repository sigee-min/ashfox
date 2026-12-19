import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  compileNodeBundle,
  readSnapshot,
  runJob,
  type CompiledBundle,
} from '@ashfox/asset-build';
import type { DevDiagnostic, DevEntryRef, DevViewerState } from '@ashfox/render-core';
import { formatDiagnosticLine } from '../diagnostics';
import { collectDistFiles, resolveHotReloadUrl } from './dist';
import { createMemo, toViewerDiagnostics } from './memo';
import { DEV_TOOLCHAIN, initialDevEntry, listDevEntries, narrowToDevEntry } from './select';
import type { DevServerPayload } from './server';
import type { DevView } from './viewerState';

const VIEW_CACHE_LIMIT = 8;

/** Session compile counters; one view compile per changed selected closure, one bundle per changed workspace. */
export interface DevCompileStats {
  readonly viewCompiles: number;
  readonly bundleCompiles: number;
}

const printTerminalDiagnostics = (diagnostics: readonly DevDiagnostic[]): void => {
  for (const d of diagnostics) process.stderr.write(formatDiagnosticLine(d, 'ashfox dev'));
};

const reportRevision = (state: DevViewerState, bundleOk: boolean, started: number): void => {
  const status = !state.ok
    ? 'failed'
    : !bundleOk
      ? 'bundle failed'
      : state.auditScore !== null
        ? `audit ${state.auditScore}${state.auditDelta === null ? '' : ` (${state.auditDelta >= 0 ? '+' : ''}${state.auditDelta})`}`
        : 'ok';
  process.stdout.write(
    `[ashfox dev] ${state.entry} (${state.kind}) · ${status} · ${Date.now() - started}ms\n`,
  );
};

const resolveSnapshotTarget = (resolvedInput: string) => {
  if (!fs.statSync(resolvedInput).isDirectory()) {
    return {
      target: resolvedInput,
      selectedFile: resolvedInput.endsWith('.ashfox') ? fs.realpathSync(resolvedInput) : undefined,
    };
  }
  const config = ['.ashfoxworkspace', '.ashfoxworkspace.mjs']
    .map((name) => path.join(resolvedInput, name))
    .find((candidate) => fs.existsSync(candidate));
  if (!config)
    throw new BuildFailure('dev.input', `No .ashfoxworkspace found in ${resolvedInput}`, 2);
  return { target: config, selectedFile: undefined };
};

/**
 * The dev session's single compile authority. Each revision reads the workspace once, compiles the
 * selected entry's narrowed closure in a worker (memoized by closure hash), and builds the bundle in
 * a worker (memoized by workspace hash; the node build cache keeps unchanged entries cached).
 */
export const createDevEvaluator = (
  resolvedInput: string,
  executable: string,
  signal: AbortSignal,
): {
  readonly evaluate: () => Promise<DevServerPayload>;
  readonly select: (id: string) => boolean;
  readonly stats: () => DevCompileStats;
} => {
  let revision = 0;
  let selected: string | null = null;
  let entries: readonly DevEntryRef[] = [];
  const scores = new Map<string, number | null>();
  let lastGood: DevViewerState | null = null;
  let distFiles: ReadonlyMap<string, Uint8Array> = new Map();
  const views = createMemo<DevView>(VIEW_CACHE_LIMIT, signal, (snapshot) =>
    runJob<DevView>(executable, { devView: { input: resolvedInput, snapshot } }, signal),
  );
  const bundles = createMemo(1, signal, (snapshot) =>
    compileNodeBundle(snapshot, DEV_TOOLCHAIN, signal, { offloadSingleTask: true }).then(
      (bundle: CompiledBundle) => collectDistFiles(bundle),
    ),
  );
  const failRevision = (
    diagnostics: readonly DevDiagnostic[],
    started: number,
  ): DevServerPayload => {
    printTerminalDiagnostics(diagnostics);
    const state: DevViewerState =
      lastGood && lastGood.selected === selected
        ? { ...lastGood, revision, products: entries, ok: false, diagnostics }
        : {
            revision,
            ok: false,
            kind: 'error',
            entry: path.basename(resolvedInput),
            selected: selected ?? '',
            products: entries,
            auditScore: null,
            auditDelta: null,
            diagnostics,
            inspectRefs: [],
          };
    reportRevision(state, false, started);
    return { state, distFiles };
  };
  return {
    evaluate: async () => {
      revision += 1;
      const started = Date.now();
      try {
        const { target, selectedFile } = resolveSnapshotTarget(resolvedInput);
        const snapshot = readSnapshot(target);
        entries = listDevEntries(snapshot);
        selected = selected ?? initialDevEntry(snapshot, entries, selectedFile);
        const narrowed = narrowToDevEntry(snapshot, entries, selected);
        const [view, dist] = await Promise.all([views.get(narrowed), bundles.get(snapshot)]);
        if (!view.ok) return failRevision(view.diagnostics, started);
        const exportIds = snapshot.config.exports
          .filter((t) => `${t.entry.packageName}/${t.entry.entryName}` === selected)
          .map((t) => t.name);
        let spriteFilter: 'nearest' | 'linear' | undefined;
        if (view.value.kind === 'sprite' && exportIds.length > 0) {
          const ids = new Set(exportIds);
          const pack = (snapshot.config.packs ?? []).find(
            (item) => item.format === 'game_assets' && item.assets.some((a) => ids.has(a.source)),
          );
          if (pack?.format === 'game_assets') spriteFilter = pack.spriteFilter;
        }
        const previous = scores.get(selected) ?? null;
        const state: DevViewerState = {
          ...view.value,
          ...(spriteFilter ? { spriteFilter } : {}),
          revision,
          auditDelta:
            view.value.auditScore !== null && previous !== null
              ? Number((view.value.auditScore - previous).toFixed(2))
              : null,
          selected,
          products: entries,
        };
        lastGood = state;
        scores.set(state.selected, state.auditScore);
        reportRevision(state, dist.ok, started);
        if (!dist.ok) {
          printTerminalDiagnostics(dist.diagnostics);
          return { state: { ...state, ok: false, diagnostics: dist.diagnostics }, distFiles };
        }
        distFiles = dist.value.files;
        return {
          state,
          distFiles: dist.value.files,
          assetUpdate: {
            type: 'asset_updated',
            assetId: state.entry,
            kind: state.kind,
            url: resolveHotReloadUrl(dist.value.urls, exportIds),
            hash: snapshot.hash,
            timestamp: Date.now(),
          },
        };
      } catch (error) {
        return failRevision(toViewerDiagnostics(error), started);
      }
    },
    select: (id) => {
      if (!entries.some((e) => e.id === id)) return false;
      selected = id;
      return true;
    },
    stats: () => ({ viewCompiles: views.compiles(), bundleCompiles: bundles.compiles() }),
  };
};
