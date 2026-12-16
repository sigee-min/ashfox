import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  compileNodeBundle,
  readSnapshot,
  runJob,
  type CompiledBundle,
  type Snapshot,
} from '@ashfox/asset-build';
import type { DevDiagnostic, DevEntryRef, DevViewerState } from '@ashfox/render-core';
import { formatDiagnosticLine } from '../diagnostics';
import { collectDistFiles, resolveHotReloadUrl } from './dist';
import { createMemo, toViewerDiagnostics, type Outcome } from './memo';
import { DEV_TOOLCHAIN, initialDevEntry, listDevEntries, narrowToDevEntry } from './select';
import type { DevAssetUpdateEvent, DevServerPayload } from './server';
import type { DevView } from './viewerState';

const VIEW_CACHE_LIMIT = 8;

/** Session compile counters; one view compile per changed selected closure, one bundle per changed workspace. */
export interface DevCompileStats {
  readonly viewCompiles: number;
  readonly bundleCompiles: number;
}

interface DevEvaluator {
  readonly evaluate: () => Promise<DevServerPayload>;
  /** Selects `package/entry` for the next evaluation; false when the id is not a declared entry. */
  readonly select: (id: string) => boolean;
  readonly stats: () => DevCompileStats;
}

const printTerminalDiagnostics = (diagnostics: readonly DevDiagnostic[]): void => {
  for (const d of diagnostics) process.stderr.write(formatDiagnosticLine(d, 'ashfox dev'));
};

const resolveSnapshotTarget = (
  resolvedInput: string,
): { readonly target: string; readonly selectedFile?: string } => {
  if (!fs.statSync(resolvedInput).isDirectory()) {
    if (!resolvedInput.endsWith('.ashfox')) return { target: resolvedInput };
    return { target: resolvedInput, selectedFile: fs.realpathSync(resolvedInput) };
  }
  const config = ['.ashfoxworkspace', '.ashfoxworkspace.mjs']
    .map((name) => path.join(resolvedInput, name))
    .find((candidate) => fs.existsSync(candidate));
  if (!config) {
    throw new BuildFailure('dev.input', `No .ashfoxworkspace found in ${resolvedInput}`, 2);
  }
  return { target: config };
};

const formatDeltaLabel = (delta: number | null): string =>
  delta === null ? '' : ` (${delta >= 0 ? '+' : ''}${delta})`;

const reportRevision = (state: DevViewerState, bundleOk: boolean, started: number): void => {
  const status = !state.ok
    ? 'failed'
    : !bundleOk
      ? 'bundle failed'
      : state.auditScore !== null
        ? `audit ${state.auditScore}${formatDeltaLabel(state.auditDelta)}`
        : 'ok';
  process.stdout.write(
    `[ashfox dev] ${state.entry} (${state.kind}) · ${status} · ${Date.now() - started}ms\n`,
  );
};

interface SessionMemory {
  revision: number;
  selected: string | null;
  entries: readonly DevEntryRef[];
  readonly scores: Map<string, number | null>;
  lastGood: DevViewerState | null;
  distFiles: ReadonlyMap<string, Uint8Array>;
}

const errorState = (
  memory: SessionMemory,
  input: string,
  diagnostics: readonly DevDiagnostic[],
): DevViewerState =>
  memory.lastGood && memory.lastGood.selected === memory.selected
    ? {
        ...memory.lastGood,
        revision: memory.revision,
        products: memory.entries,
        ok: false,
        diagnostics,
      }
    : {
        revision: memory.revision,
        ok: false,
        kind: 'error',
        entry: path.basename(input),
        selected: memory.selected ?? '',
        products: memory.entries,
        auditScore: null,
        auditDelta: null,
        diagnostics,
        inspectRefs: [],
      };

const composeState = (
  memory: SessionMemory,
  selected: string,
  view: DevView,
  spriteFilter?: 'nearest' | 'linear',
): DevViewerState => {
  const previous = memory.scores.get(selected) ?? null;
  const auditDelta =
    view.auditScore !== null && previous !== null
      ? Number((view.auditScore - previous).toFixed(2))
      : null;
  return {
    ...view,
    ...(spriteFilter ? { spriteFilter } : {}),
    revision: memory.revision,
    auditDelta,
    selected,
    products: memory.entries,
  };
};

type Memo<T> = ReturnType<typeof createMemo<T>>;
type DistFiles = ReturnType<typeof collectDistFiles>;

interface DevSessionContext {
  readonly input: string;
  readonly memory: SessionMemory;
  readonly views: Memo<DevView>;
  readonly bundles: Memo<DistFiles>;
}

const failRevision = (
  ctx: DevSessionContext,
  diagnostics: readonly DevDiagnostic[],
  started: number,
): DevServerPayload => {
  printTerminalDiagnostics(diagnostics);
  const state = errorState(ctx.memory, ctx.input, diagnostics);
  reportRevision(state, false, started);
  return { state, distFiles: ctx.memory.distFiles };
};

const publishRevision = (
  ctx: DevSessionContext,
  state: DevViewerState,
  dist: Outcome<DistFiles>,
  hash: string,
  started: number,
  selectedAssetIds: readonly string[],
): DevServerPayload => {
  ctx.memory.lastGood = state;
  ctx.memory.scores.set(state.selected, state.auditScore);
  reportRevision(state, dist.ok, started);
  if (!dist.ok) {
    printTerminalDiagnostics(dist.diagnostics);
    return {
      state: { ...state, ok: false, diagnostics: dist.diagnostics },
      distFiles: ctx.memory.distFiles,
    };
  }
  ctx.memory.distFiles = dist.value.files;
  const assetUpdate: DevAssetUpdateEvent = {
    type: 'asset_updated',
    assetId: state.entry,
    kind: state.kind,
    url: resolveHotReloadUrl(dist.value.urls, selectedAssetIds),
    hash,
    timestamp: Date.now(),
  };
  return { state, distFiles: dist.value.files, assetUpdate };
};

/** Catalog asset ids (export target names) that deliver the `package/entry` selection. */
const exportIdsForEntry = (snapshot: Snapshot, selected: string): readonly string[] =>
  snapshot.config.exports
    .filter((target) => `${target.entry.packageName}/${target.entry.entryName}` === selected)
    .map((target) => target.name);

const spriteFilterForEntry = (
  snapshot: Snapshot,
  exportIds: readonly string[],
): 'nearest' | 'linear' | undefined => {
  if (exportIds.length === 0) return undefined;
  const ids = new Set(exportIds);
  const pack = (snapshot.config.packs ?? []).find(
    (item) => item.format === 'game_assets' && item.assets.some((asset) => ids.has(asset.source)),
  );
  return pack?.format === 'game_assets' ? pack.spriteFilter : undefined;
};

const compileRevision = async (
  ctx: DevSessionContext,
  started: number,
): Promise<DevServerPayload> => {
  const { memory } = ctx;
  const { target, selectedFile } = resolveSnapshotTarget(ctx.input);
  const snapshot = readSnapshot(target);
  memory.entries = listDevEntries(snapshot);
  const selected = memory.selected ?? initialDevEntry(snapshot, memory.entries, selectedFile);
  memory.selected = selected;
  const narrowed = narrowToDevEntry(snapshot, memory.entries, selected);
  const [view, dist] = await Promise.all([ctx.views.get(narrowed), ctx.bundles.get(snapshot)]);
  if (!view.ok) return failRevision(ctx, view.diagnostics, started);
  const exportIds = exportIdsForEntry(snapshot, selected);
  const spriteFilter =
    view.value.kind === 'sprite' ? spriteFilterForEntry(snapshot, exportIds) : undefined;
  return publishRevision(
    ctx,
    composeState(memory, selected, view.value, spriteFilter),
    dist,
    snapshot.hash,
    started,
    exportIds,
  );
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
): DevEvaluator => {
  const ctx: DevSessionContext = {
    input: resolvedInput,
    memory: {
      revision: 0,
      selected: null,
      entries: [],
      scores: new Map(),
      lastGood: null,
      distFiles: new Map(),
    },
    views: createMemo(VIEW_CACHE_LIMIT, signal, (snapshot) =>
      runJob<DevView>(executable, { devView: { input: resolvedInput, snapshot } }, signal),
    ),
    bundles: createMemo(1, signal, (snapshot) =>
      compileNodeBundle(snapshot, DEV_TOOLCHAIN, signal, { offloadSingleTask: true }).then(
        (bundle: CompiledBundle) => collectDistFiles(bundle),
      ),
    ),
  };
  return {
    evaluate: async () => {
      ctx.memory.revision += 1;
      const started = Date.now();
      try {
        return await compileRevision(ctx, started);
      } catch (error) {
        return failRevision(ctx, toViewerDiagnostics(error), started);
      }
    },
    select: (id) => {
      if (!ctx.memory.entries.some((e) => e.id === id)) return false;
      ctx.memory.selected = id;
      return true;
    },
    stats: () => ({ viewCompiles: ctx.views.compiles(), bundleCompiles: ctx.bundles.compiles() }),
  };
};
