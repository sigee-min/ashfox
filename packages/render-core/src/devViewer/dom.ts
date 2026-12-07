import { computeWaveformBars } from '@ashfox/internal-contracts';
import type { DevDiagnostic, DevEntryRef, DevInspectRef, ViewerDom } from './contract';

/** Create an HTML element with optional text content and inline style overrides. */
export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  styles?: Partial<CSSStyleDeclaration>,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (styles) Object.assign(node.style, styles);
  return node;
};

const createInspectCard = (): {
  readonly card: HTMLDivElement;
  readonly inspectEl: HTMLElement;
  readonly copyBtn: HTMLButtonElement;
} => {
  const card = el('div', undefined, {
    padding: '10px',
    background: '#1b222c',
    borderRadius: '6px',
  });
  const inspectEl = el('pre', 'Click a part, room, or anchor to inspect.', {
    margin: '0 0 8px 0',
    whiteSpace: 'pre-wrap',
  });
  const copyBtn = el('button', 'Copy Source Ref', {
    display: 'none',
    padding: '6px 10px',
    background: '#2b6cb0',
    color: '#fff',
    border: '0',
    borderRadius: '4px',
    cursor: 'pointer',
  });
  card.append(inspectEl, copyBtn);
  return { card, inspectEl, copyBtn };
};

/** Create and mount the dev viewer DOM shell, viewport, and sidebar elements. */
export const createViewerDom = (): ViewerDom => {
  document.body.style.margin = '0';
  document.body.style.background = '#11151b';
  document.body.style.color = '#e5ebf2';
  document.body.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
  const shell = el('div', undefined, {
    display: 'grid',
    gridTemplateColumns: '1fr 340px',
    height: '100vh',
  });
  const viewport = el('div', undefined, {
    position: 'relative',
    overflow: 'hidden',
    background: '#171c24',
  });
  const preview2d = el('div', undefined, {
    position: 'absolute',
    inset: '0',
    display: 'none',
    alignItems: 'center',
    justifyContent: 'center',
  });
  viewport.appendChild(preview2d);
  const sidebar = el('aside', undefined, {
    padding: '14px',
    borderLeft: '1px solid #28303d',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    fontSize: '12px',
  });
  const titleEl = el('div', 'Ashfox Dev', { fontWeight: '700', fontSize: '14px' });
  const auditEl = el('div', 'Audit: -', { color: '#9ab0c9' });
  const { card, inspectEl, copyBtn } = createInspectCard();
  const diagEl = el('div', undefined, { display: 'flex', flexDirection: 'column', gap: '8px' });
  const entrySelect = el('select', undefined, { width: '100%' });
  const playback = el('div', undefined, { display: 'flex', flexDirection: 'column', gap: '4px' });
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
    const card = el('div', undefined, {
      padding: '8px',
      borderRadius: '6px',
      background: '#2b191c',
      border: '1px solid #6b2931',
    });
    const where = diag.location
      ? `${diag.location.file}:${diag.location.line}:${diag.location.column}`
      : (diag.file ?? '');
    const head = el('div', `[${diag.code}] ${where}`, {
      color: '#ff9ca3',
      fontWeight: '600',
    });
    const msg = el('div', diag.message, { marginTop: '4px' });
    card.append(head, msg);
    if (diag.hint) card.appendChild(el('div', diag.hint, { marginTop: '4px', color: '#ffd485' }));
    dom.diagEl.appendChild(card);
  }
};

/** Render an audio waveform preview onto an HTML canvas using the canonical bar layout. */
export const renderWaveCanvas = (wave: readonly number[]): HTMLCanvasElement => {
  const canvas = el('canvas', undefined, {
    maxWidth: '90%',
    borderRadius: '6px',
    background: '#0e1319',
  });
  canvas.width = 640;
  canvas.height = 240;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const bars = computeWaveformBars(wave, {
    width: canvas.width,
    height: canvas.height,
    paddingY: canvas.height * 0.08,
    minBarHeight: 2,
    barWidthRatio: 0.65,
    minBarWidth: 2,
  });
  ctx.fillStyle = '#e4a851';
  for (const bar of bars) {
    ctx.fillRect(bar.x, bar.y, bar.width, bar.height);
  }
  return canvas;
};
