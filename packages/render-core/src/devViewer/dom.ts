import { computeWaveformBars } from '@ashfox/internal-contracts';
import type { AssetViewer } from '../viewer/assetViewer';
import type {
  DevDiagnostic,
  DevEntryRef,
  DevInspectRef,
  DevSoundPreview,
  ViewerDom,
} from './contract';

const DEV_VIEWER_CSS = `
body{margin:0;background:#11151b;color:#e5ebf2;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.af-shell{display:grid;grid-template-columns:1fr 340px;height:100vh}
.af-viewport{position:relative;overflow:hidden;background:#171c24}
.af-preview2d{position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:#171c24}
.af-sidebar{padding:14px;border-left:1px solid #28303d;overflow-y:auto;display:flex;flex-direction:column;gap:12px;font-size:12px}
.af-title{font-weight:700;font-size:14px}
.af-audit{color:#9ab0c9}
.af-card{padding:10px;background:#1b222c;border-radius:6px}
.af-inspect{margin:0 0 8px 0;white-space:pre-wrap}
.af-copy{display:none;padding:6px 10px;background:#2b6cb0;color:#fff;border:0;border-radius:4px;cursor:pointer}
.af-col{display:flex;flex-direction:column;gap:6px}
.af-diag{padding:8px;border-radius:6px;background:#2b191c;border:1px solid #6b2931}
.af-row{display:flex;gap:6px;align-items:center}
.af-sounds{display:flex;flex-direction:column;gap:12px;align-items:center;width:90%}
`;

/** Create an HTML element with optional text content and inline style overrides. */
export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  styles?: Partial<CSSStyleDeclaration>,
  className?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  if (styles) Object.assign(node.style, styles);
  return node;
};

/** Create and mount the dev viewer DOM shell, viewport, and sidebar elements. */
export const createViewerDom = (): ViewerDom => {
  document.head.appendChild(el('style', DEV_VIEWER_CSS));
  const shell = el('div', undefined, undefined, 'af-shell');
  const viewport = el('div', undefined, undefined, 'af-viewport');
  const preview2d = el('div', undefined, { display: 'none' }, 'af-preview2d');
  viewport.appendChild(preview2d);
  const sidebar = el('aside', undefined, undefined, 'af-sidebar');
  const titleEl = el('div', 'Ashfox Dev', undefined, 'af-title');
  const auditEl = el('div', 'Audit: -', undefined, 'af-audit');
  const card = el('div', undefined, undefined, 'af-card');
  const inspectEl = el('pre', 'Click a part, room, or anchor to inspect.', undefined, 'af-inspect');
  const copyBtn = el('button', 'Copy Source Ref', { display: 'none' }, 'af-copy');
  card.append(inspectEl, copyBtn);
  const diagEl = el('div', undefined, { gap: '8px' }, 'af-col');
  const entrySelect = el('select', undefined, { width: '100%' });
  const playback = el('div', undefined, undefined, 'af-col');
  sidebar.append(entrySelect, titleEl, auditEl, playback, card, diagEl);
  shell.append(viewport, sidebar);
  document.body.appendChild(shell);
  return {
    viewport,
    preview2d,
    titleEl,
    auditEl,
    inspectEl,
    copyBtn,
    diagEl,
    entrySelect,
    playback,
  };
};

const formatVec = (vec: readonly number[] | undefined): string =>
  vec ? `[${vec.map((n) => Number(n.toFixed(2))).join(', ')}]` : '-';

/** Update the sidebar inspection readout and copy-ref button for the active selection. */
export const renderInspectSelection = (dom: ViewerDom, ref: DevInspectRef | null): void => {
  if (!ref) {
    dom.inspectEl.textContent = 'Click a part, room, or anchor to inspect.';
    dom.copyBtn.style.display = 'none';
    return;
  }
  dom.inspectEl.textContent = [
    `symbol: ${ref.symbol} (${ref.kind})`,
    `source: ${ref.sourceRef}`,
    `pos: ${formatVec(ref.position)}`,
    `dims: ${formatVec(ref.dims)}`,
  ].join('\n');
  dom.copyBtn.style.display = 'inline-block';
  dom.copyBtn.textContent = 'Copy Source Ref';
  dom.copyBtn.onclick = () => {
    void navigator.clipboard?.writeText(ref.sourceRef);
    dom.copyBtn.textContent = 'Copied!';
  };
};

/** Lists every declared workspace entry with the session's selection marked. */
export const renderEntrySelect = (
  dom: ViewerDom,
  products: readonly DevEntryRef[],
  selected: string,
): void => {
  dom.entrySelect.replaceChildren(
    ...products.map((product) => {
      const option = el('option', product.id);
      option.value = product.id;
      option.selected = product.id === selected;
      return option;
    }),
  );
};

/** Render diagnostic cards into the dev viewer sidebar. */
export const renderDiagnostics = (dom: ViewerDom, diagnostics: readonly DevDiagnostic[]): void => {
  dom.diagEl.replaceChildren();
  for (const diag of diagnostics) {
    const card = el('div', undefined, undefined, 'af-diag');
    const where = diag.location
      ? `${diag.location.file}:${diag.location.line}:${diag.location.column}`
      : (diag.file ?? '');
    card.append(
      el('div', `[${diag.code}] ${where}`, { color: '#ff9ca3', fontWeight: '600' }),
      el('div', diag.message, { marginTop: '4px' }),
    );
    if (diag.hint) card.appendChild(el('div', diag.hint, { marginTop: '4px', color: '#ffd485' }));
    dom.diagEl.appendChild(card);
  }
};

/** Renders clip selector, play/pause, and scrub slider wired to the shared asset viewer playback. */
export const renderPlaybackControls = (
  dom: ViewerDom,
  viewer: AssetViewer,
  allowRestPose: boolean,
): void => {
  dom.playback.replaceChildren();
  const state = viewer.playback.getState();
  if (state.clips.length === 0) return;
  const select = el('select');
  const addOpt = (value: string, label: string, selected: boolean) => {
    const option = el('option', label);
    option.value = value;
    option.selected = selected;
    select.append(option);
  };
  if (allowRestPose) addOpt('', 'rest pose', state.activeClip === null);
  for (const name of state.clips) addOpt(name, name, name === state.activeClip);
  const toggleBtn = el('button', state.playing ? 'Pause' : 'Play', { cursor: 'pointer' });
  const scrub = el('input', undefined, { flex: '1' });
  Object.assign(scrub, {
    type: 'range',
    min: '0',
    max: '1000',
    value: String(Math.round(state.progress * 1000)),
  });
  const syncLabel = () =>
    void (toggleBtn.textContent = viewer.playback.getState().playing ? 'Pause' : 'Play');
  select.onchange = () => {
    viewer.setClip(select.value || null, true, false);
    syncLabel();
  };
  toggleBtn.onclick = () => {
    viewer.setPlaying(!viewer.playback.getState().playing);
    syncLabel();
  };
  scrub.oninput = () => viewer.seek(Number(scrub.value) / 1000);
  const row = el('div', undefined, undefined, 'af-row');
  row.append(toggleBtn, scrub);
  dom.playback.append(el('div', 'Clip'), select, row);
};

/** Builds the sound overlay and a disposer for the media it owns. */
export const createSoundPreviews = (
  sounds: readonly DevSoundPreview[],
): { readonly element: HTMLDivElement; readonly dispose: () => void } => {
  const list = el('div', undefined, undefined, 'af-sounds');
  const media: HTMLAudioElement[] = [];
  for (const sound of sounds) {
    const canvas = el('canvas', undefined, {
      maxWidth: '90%',
      borderRadius: '6px',
      background: '#0e1319',
    });
    canvas.width = 640;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#e4a851';
      for (const bar of computeWaveformBars(sound.wave, {
        width: 640,
        height: 240,
        paddingY: 19.2,
        minBarHeight: 2,
        barWidthRatio: 0.65,
        minBarWidth: 2,
      })) {
        ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
      }
    }
    const audio = el('audio');
    audio.controls = true;
    audio.src = `data:audio/wav;base64,${sound.wav}`;
    list.append(el('div', sound.label), canvas, audio);
    media.push(audio);
  }
  return {
    element: list,
    dispose: () => {
      for (const audio of media) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    },
  };
};
