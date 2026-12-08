import type { DevViewerState, ViewerContext } from './contract';
import { renderDiagnostics, renderEntrySelect, renderInspectSelection } from './dom';
import {
  disposeActiveScene,
  isCurrentLoad,
  mount2dContent,
  mountModelContent,
  mountStructureContent,
  mountVfxContent,
  type SceneMountLoaders,
} from './scene';

interface DevViewerRefreshDeps {
  readonly fetchState: () => Promise<DevViewerState | null>;
  readonly resolveEntryIntent: (selected: string) => string | null;
  readonly selectEntry: (id: string) => Promise<boolean>;
  readonly syncEntryParam: (id: string | null) => void;
  readonly loaders?: SceneMountLoaders;
}

const beginLoadGeneration = (ctx: ViewerContext): number => {
  ctx.loadToken += 1;
  return ctx.loadToken;
};

/** Invalidates in-flight loads and disposes all active scene, highlight, and lighting GPU resources. */
export const disposeDevViewer = (ctx: ViewerContext): void => {
  ctx.disposed = true;
  ctx.loadToken += 1;
  disposeActiveScene(ctx);
};

const applyViewerState = async (
  ctx: ViewerContext,
  state: DevViewerState,
  token: number,
  loaders?: SceneMountLoaders,
): Promise<void> => {
  if (!isCurrentLoad(ctx, token)) return;
  ctx.dom.titleEl.textContent = `${state.entry} (${state.kind})`;
  const delta =
    state.auditDelta !== null ? ` (${state.auditDelta >= 0 ? '+' : ''}${state.auditDelta})` : '';
  ctx.dom.auditEl.textContent = `Audit: ${state.auditScore !== null ? `${state.auditScore}${delta}` : '-'}`;
  renderEntrySelect(ctx.dom, state.products, state.selected);
  renderDiagnostics(ctx.dom, state.diagnostics);
  ctx.activeRefs = state.inspectRefs;
  renderInspectSelection(ctx.dom, state.inspectRefs[0] ?? null);
  if (!state.ok) return;
  if (state.document) return mountModelContent(ctx, state.document, token, loaders);
  if (state.structure)
    return mountStructureContent(ctx, state.structure, state.inspectRefs, token, loaders);
  if (state.vfx) return mountVfxContent(ctx, state.vfx, token, loaders);
  mount2dContent(ctx, state);
};

/** Creates a monotonic generation-guarded refresh runner shared by initial load and SSE updates. */
export const createDevViewerRefresher =
  (ctx: ViewerContext, deps: DevViewerRefreshDeps): (() => Promise<void>) =>
  async (): Promise<void> => {
    const token = beginLoadGeneration(ctx);
    const state = await deps.fetchState();
    if (!state || !isCurrentLoad(ctx, token)) return;
    const requested = deps.resolveEntryIntent(state.selected);
    if (requested && (await deps.selectEntry(requested))) return;
    if (!isCurrentLoad(ctx, token)) return;
    deps.syncEntryParam(state.selected || null);
    await applyViewerState(ctx, state, token, deps.loaders);
  };
