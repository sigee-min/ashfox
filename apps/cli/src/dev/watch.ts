import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BuildFailure,
  checkNodeSnapshot,
  compileNodeBundle,
  readSnapshot,
  type CompiledBundle,
  type NodeCheckResult,
  type Snapshot,
} from '@ashfox/asset-build';
import { evaluateSoundQuality } from '@ashfox/audio-core';
import {
  collectInspectRefs,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  renderWorldPerspectivePng,
} from '@ashfox/engine-core';
import type { DevDiagnostic, DevViewerState } from '@ashfox/render-core';
import { prepare } from '../observe/prepare';
import {
  startDevServer,
  type DevAssetUpdateEvent,
  type DevServerHandle,
  type DevServerPayload,
} from './server';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.ashfox-cache', 'dist', 'build']);
const DEBOUNCE_MS = 80;

const soundWaveBins = (wav: Uint8Array, frames: number, channels: number, bins = 128): number[] => {
  const buf = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
  return Array.from({ length: bins }, (_, x) => {
    const start = Math.floor((x * frames) / bins);
    const end = Math.floor(((x + 1) * frames) / bins);
    let peak = 0;
    for (let i = start; i < end; i++) {
      for (let ch = 0; ch < channels; ch++) {
        peak = Math.max(peak, Math.abs(buf.readInt16LE(44 + (i * channels + ch) * 2) / 32768));
      }
    }
    return peak;
  });
};

const computeAuditScore = (
  prepared: ReturnType<typeof prepare>,
  checked: NodeCheckResult,
): number | null => {
  const checkedScore = checked.products[0]?.audit?.score;
  if (typeof checkedScore === 'number') return Number(checkedScore.toFixed(2));
  const product = prepared.product;
  if (product?.kind === 'model') {
    const report = evaluateAssetQuality({ model: product.model, telemetry: product.telemetry });
    return Number(report.score.toFixed(2));
  }
  if (product?.kind === 'structure') return Number(product.structure.audit.score.toFixed(2));
  if (product?.kind === 'world') return Number(product.audit.score.toFixed(2));
  if (prepared.sprite) {
    const s = prepared.sprite;
    const report = evaluateSpriteQuality({
      profile: s.profile,
      raster: {
        width: s.receipt.width,
        height: s.receipt.height,
        rgba: {
          length: s.rgba.length,
          at: (i: number) => s.rgba[i],
          copy: () => new Uint8Array(s.rgba),
          [Symbol.iterator]: () => s.rgba[Symbol.iterator](),
        },
      },
      telemetry: s.telemetry,
    });
    return Number(report.score.toFixed(2));
  }
  if (product?.kind === 'sound' && product.sounds.length > 0) {
    return Number(evaluateSoundQuality(product.sounds).score.toFixed(2));
  }
  return null;
};

const toViewerDiagnostics = (error: unknown): readonly DevDiagnostic[] => {
  if (error instanceof BuildFailure) {
    if (error.diagnostics && error.diagnostics.length > 0) return error.diagnostics;
    return [
      {
        severity: 'error',
        code: error.code,
        message: error.message,
        ...(error.hint !== undefined ? { hint: error.hint } : {}),
      },
    ];
  }
  return [
    {
      severity: 'error',
      code: 'dev.compile',
      message: error instanceof Error ? error.message : String(error),
    },
  ];
};

const printTerminalDiagnostics = (diagnostics: readonly DevDiagnostic[]): void => {
  for (const d of diagnostics) {
    const loc = d.file && !d.message.startsWith(d.file) ? `${d.file}: ` : '';
    process.stderr.write(`ashfox dev [${d.code}]: ${loc}${d.message}\n`);
    if (d.hint) process.stderr.write(`  ${d.hint}\n`);
  }
};

const formatDeltaLabel = (delta: number | null): string => {
  if (delta === null) return '';
  return ` (${delta >= 0 ? '+' : ''}${delta})`;
};

const resolveSnapshotTarget = (
  resolvedInput: string,
): { readonly target: string; readonly selectedFile?: string } => {
  if (!fs.statSync(resolvedInput).isDirectory()) {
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

const mountNameForCatalogAsset = (directory: string, id: string): string => {
  const normalized = directory.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (normalized === 'dist') return id;
  if (normalized.startsWith('dist/')) return normalized.slice('dist/'.length);
  return id;
};

const addAssetDistFiles = (
  asset: CompiledBundle['catalog']['assets'][number],
  artifactMap: ReadonlyMap<string, Uint8Array>,
  files: Map<string, Uint8Array>,
): { readonly packUrl?: string; readonly exportUrl?: string } => {
  const mount = mountNameForCatalogAsset(asset.directory, asset.id);
  const prefix = `assets/${asset.id}/`;
  let packUrl: string | undefined;
  let exportUrl: string | undefined;
  for (const file of asset.files) {
    const bytes = artifactMap.get(file.path);
    if (!bytes) continue;
    const rel = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : file.path;
    files.set(`${mount}/${rel}`, bytes);
    if (rel.startsWith('game-assets/')) {
      const shortRel = rel.slice('game-assets/'.length);
      files.set(`${mount}/${shortRel}`, bytes);
      if (shortRel === 'assets.json' && !packUrl) packUrl = `/dist/${mount}/${shortRel}`;
    } else if (!exportUrl && asset.kind !== 'pack') {
      exportUrl = `/dist/${mount}/${rel}`;
    }
  }
  return { ...(packUrl ? { packUrl } : {}), ...(exportUrl ? { exportUrl } : {}) };
};

const collectDistFiles = (
  bundle: CompiledBundle,
): {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly preferredUrl?: string;
} => {
  const files = new Map<string, Uint8Array>();
  const artifactMap = new Map(bundle.artifacts.map((a) => [a.path, a.bytes]));
  let packUrl: string | undefined;
  let firstExportUrl: string | undefined;
  for (const asset of bundle.catalog.assets) {
    const urls = addAssetDistFiles(asset, artifactMap, files);
    if (!packUrl && urls.packUrl) packUrl = urls.packUrl;
    if (!firstExportUrl && urls.exportUrl) firstExportUrl = urls.exportUrl;
  }
  const catalogBytes = artifactMap.get('catalog.json');
  if (catalogBytes) files.set('catalog.json', catalogBytes);
  for (const binding of bundle.bindings ?? []) {
    files.set(`bindings/${binding.fileName}`, Buffer.from(binding.content, 'utf8'));
  }
  for (const sdkFile of bundle.sdk ?? []) {
    files.set(`sdk/${sdkFile.fileName}`, Buffer.from(sdkFile.content, 'utf8'));
  }
  const preferredUrl = packUrl ?? firstExportUrl;
  return { files, ...(preferredUrl ? { preferredUrl } : {}) };
};

const buildDistOrError = async (
  snapshot: Snapshot,
  signal: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly files: ReadonlyMap<string, Uint8Array>;
      readonly preferredUrl?: string;
    }
  | { readonly ok: false; readonly diagnostics: readonly DevDiagnostic[] }
> => {
  try {
    const bundle = await compileNodeBundle(snapshot, 'ashfox-dev', signal);
    return { ok: true, ...collectDistFiles(bundle) };
  } catch (error) {
    return { ok: false, diagnostics: toViewerDiagnostics(error) };
  }
};

type ViewerBaseState = {
  revision: number;
  ok: true;
  kind: DevViewerState['kind'];
  entry: string;
  auditScore: number | null;
  auditDelta: number | null;
  diagnostics: [];
  inspectRefs: DevViewerState['inspectRefs'];
};

const attachViewerPayload = (
  base: ViewerBaseState,
  prepared: ReturnType<typeof prepare>,
): DevViewerState => {
  const product = prepared.product;
  if (prepared.kind === 'model' && prepared.document)
    return { ...base, document: prepared.document };
  if (product?.kind === 'structure') {
    const s = product.structure;
    return {
      ...base,
      structure: {
        id: s.id,
        size: s.grid.size,
        bakedMesh: s.bakedMesh,
        customModels: s.customModels,
        playableMeta: s.playableMeta,
        floors: s.grid.floors,
        rooms: s.grid.rooms,
      },
    };
  }
  if (prepared.sprite) return { ...base, png: Buffer.from(prepared.sprite.png).toString('base64') };
  if (product?.kind === 'sound' && product.sounds[0]) {
    const s = product.sounds[0];
    return { ...base, wave: soundWaveBins(s.wav, s.frames, s.channels) };
  }
  if (product?.kind === 'vfx') return { ...base, vfx: product.vfx };
  if (product?.kind === 'world') {
    return {
      ...base,
      png: Buffer.from(renderWorldPerspectivePng(product.world)).toString('base64'),
    };
  }
  return base;
};

const toViewerState = (
  input: string,
  snapshot: Snapshot,
  checked: NodeCheckResult,
  prepared: ReturnType<typeof prepare>,
  revision: number,
  prevScore: number | null,
): DevViewerState => {
  const auditScore = computeAuditScore(prepared, checked);
  const auditDelta =
    auditScore !== null && prevScore !== null ? Number((auditScore - prevScore).toFixed(2)) : null;
  const product = prepared.product;
  const inspectRefs = collectInspectRefs(snapshot.files, {
    document: prepared.document,
    structure: product?.kind === 'structure' ? product.structure : undefined,
  });
  const entryName =
    product?.entry.entryName ?? prepared.products?.[0]?.entry.entryName ?? path.basename(input);
  return attachViewerPayload(
    {
      revision,
      ok: true as const,
      kind: prepared.kind,
      entry: entryName,
      auditScore,
      auditDelta,
      diagnostics: [],
      inspectRefs,
    },
    prepared,
  );
};

const buildViewerPayload = async (
  input: string,
  revision: number,
  prevScore: number | null,
  prevDistFiles: ReadonlyMap<string, Uint8Array>,
  signal: AbortSignal,
): Promise<DevServerPayload> => {
  const { target, selectedFile } = resolveSnapshotTarget(input);
  const snapshot: Snapshot = readSnapshot(target);
  const checked = await checkNodeSnapshot(snapshot, signal);
  const prepared = prepare(snapshot, selectedFile);
  const baseState = toViewerState(input, snapshot, checked, prepared, revision, prevScore);
  const dist = await buildDistOrError(snapshot, signal);
  if (!dist.ok) {
    printTerminalDiagnostics(dist.diagnostics);
    return {
      state: { ...baseState, ok: false, diagnostics: dist.diagnostics },
      distFiles: prevDistFiles,
    };
  }
  const assetUpdate: DevAssetUpdateEvent = {
    type: 'asset_updated',
    assetId: baseState.entry,
    kind: baseState.kind,
    url: dist.preferredUrl ?? '/api/state',
    hash: checked.sourceHash,
    timestamp: Date.now(),
  };
  return { state: baseState, distFiles: dist.files, assetUpdate };
};

const collectWatchDirs = (rootDir: string): string[] => {
  const dirs = [rootDir];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      dirs.push(full);
      stack.push(full);
    }
  }
  return dirs;
};

const shouldIgnoreFilename = (filename: string | null): boolean => {
  if (!filename) return false;
  const normalized = filename.replaceAll('\\', '/');
  return normalized.split('/').some((seg) => IGNORED_DIRS.has(seg));
};

export interface DevSession {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

const createStateEvaluator = (resolvedInput: string, signal: AbortSignal) => {
  let revision = 0;
  let lastScore: number | null = null;
  let lastGood: DevViewerState | null = null;
  let lastDistFiles: ReadonlyMap<string, Uint8Array> = new Map();
  return async (): Promise<DevServerPayload> => {
    revision += 1;
    const started = Date.now();
    try {
      const payload = await buildViewerPayload(
        resolvedInput,
        revision,
        lastScore,
        lastDistFiles,
        signal,
      );
      lastDistFiles = payload.distFiles;
      if (payload.state.ok) {
        lastGood = payload.state;
        lastScore = payload.state.auditScore;
        const scoreText =
          payload.state.auditScore !== null
            ? `audit ${payload.state.auditScore}${formatDeltaLabel(payload.state.auditDelta)}`
            : 'ok';
        process.stdout.write(
          `[ashfox dev] ${payload.state.entry} (${payload.state.kind}) · ${scoreText} · ${Date.now() - started}ms\n`,
        );
      } else {
        process.stdout.write(
          `[ashfox dev] ${payload.state.entry} (${payload.state.kind}) · bundle failed · ${Date.now() - started}ms\n`,
        );
      }
      return payload;
    } catch (error) {
      const diagnostics = toViewerDiagnostics(error);
      printTerminalDiagnostics(diagnostics);
      const state: DevViewerState = lastGood
        ? { ...lastGood, revision, ok: false, diagnostics }
        : {
            revision,
            ok: false,
            kind: 'error',
            entry: path.basename(resolvedInput),
            auditScore: null,
            auditDelta: null,
            diagnostics,
            inspectRefs: [],
          };
      return { state, distFiles: lastDistFiles };
    }
  };
};

const createDebouncedRunner = (signal: AbortSignal, onRebuild: () => Promise<void>) => {
  let rebuilding = false;
  let queued = false;
  const runNext = async (): Promise<void> => {
    if (signal.aborted) return;
    if (rebuilding) {
      queued = true;
      return;
    }
    rebuilding = true;
    try {
      await onRebuild();
    } finally {
      rebuilding = false;
      if (queued) {
        queued = false;
        void runNext();
      }
    }
  };
  return runNext;
};

const syncDirectoryWatchers = (
  watchRoot: string,
  watchers: Map<string, fs.FSWatcher>,
  onFsEvent: (filename: string | null) => void,
): void => {
  const activeDirs = new Set(collectWatchDirs(watchRoot));
  for (const [dir, watcher] of watchers) {
    if (activeDirs.has(dir)) continue;
    watcher.close();
    watchers.delete(dir);
  }
  for (const dir of activeDirs) {
    if (!watchers.has(dir)) {
      watchers.set(
        dir,
        fs.watch(dir, (_event, filename) => onFsEvent(filename)),
      );
    }
  }
};

const attachDirectoryWatchers = (
  watchRoot: string,
  signal: AbortSignal,
  onRebuild: () => Promise<void>,
): (() => void) => {
  const watchers = new Map<string, fs.FSWatcher>();
  const runNext = createDebouncedRunner(signal, onRebuild);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onFsEvent = (filename: string | null): void => {
    if (shouldIgnoreFilename(filename)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      syncDirectoryWatchers(watchRoot, watchers, onFsEvent);
      void runNext();
    }, DEBOUNCE_MS);
  };
  syncDirectoryWatchers(watchRoot, watchers, onFsEvent);
  return () => {
    if (timer) clearTimeout(timer);
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
};

const resolveWatchRoot = (resolvedInput: string): string => {
  if (fs.statSync(resolvedInput).isDirectory()) return resolvedInput;
  try {
    return readSnapshot(resolveSnapshotTarget(resolvedInput).target).root;
  } catch {
    let dir = path.dirname(resolvedInput);
    while (true) {
      if (
        fs.existsSync(path.join(dir, '.ashfoxworkspace')) ||
        fs.existsSync(path.join(dir, '.ashfoxworkspace.mjs'))
      ) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return path.dirname(resolvedInput);
      dir = parent;
    }
  }
};

export const startDevSession = async (
  input: string,
  port: number,
  signal: AbortSignal,
): Promise<DevSession> => {
  const resolvedInput = path.resolve(input);
  if (!fs.existsSync(resolvedInput)) {
    throw new BuildFailure('dev.input', `Input path not found: ${input}`, 2);
  }
  const evaluate = createStateEvaluator(resolvedInput, signal);
  const watchRoot = resolveWatchRoot(resolvedInput);
  const server: DevServerHandle = await startDevServer(
    port,
    await evaluate(),
    path.join(watchRoot, 'dist'),
  );
  const stopWatching = attachDirectoryWatchers(watchRoot, signal, async () =>
    server.setState(await evaluate()),
  );
  return {
    url: server.url,
    port: server.port,
    close: async () => {
      stopWatching();
      await server.close();
    },
  };
};
