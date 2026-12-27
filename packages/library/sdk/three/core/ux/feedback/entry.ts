import type { FocusRoute, InputFocus } from '../focus';

export interface TextIntent {
  readonly kind: 'chat' | 'command';
  readonly text: string;
}

/** Bind a host-localized single-line input over the field ribbon. The browser
 * owns selection, grapheme editing, scrolling and IME. Keep PlayerInput bound
 * and pass only routed actions here. Call finishFrame after draining edges. */
export class TextEntry {
  private readonly listeners = new AbortController();
  private history: TextIntent[] = [];
  private index = 0;
  private draft = '';
  private mode?: TextIntent['kind'];
  private before?: { text: string; start: number; end: number };
  private ended = false;
  constructor(
    private readonly focus: InputFocus,
    private readonly control: string,
    private readonly field: HTMLInputElement,
  ) {
    const opts = { signal: this.listeners.signal };
    field.hidden = true;
    field.addEventListener(
      'compositionstart',
      () => {
        if (!this.active) return;
        this.before = {
          text: field.value,
          start: field.selectionStart ?? 0,
          end: field.selectionEnd ?? 0,
        };
        this.ended = false;
        focus.composing = true;
      },
      opts,
    );
    field.addEventListener(
      'compositionend',
      () => {
        if (this.before) this.ended = true;
      },
      opts,
    );
  }
  private get active() {
    return !!this.mode && this.focus.target === this.control;
  }
  open(kind: TextIntent['kind'], draft = '') {
    if (
      this.mode ||
      this.listeners.signal.aborted ||
      !this.focus.push({ kind: 'text', control: this.control })
    )
      return false;
    this.mode = kind;
    this.index = this.history.length;
    this.field.value = draft;
    this.finishFrame();
    return true;
  }
  private close() {
    this.before = this.mode = undefined;
    this.ended = false;
    this.field.hidden = true;
    this.field.value = this.draft = '';
  }
  /** Forward the pop and composition effects even without an editing action. */
  route(route: FocusRoute, action?: 'previous' | 'next' | 'submit'): TextIntent | undefined {
    if (!this.mode || route.owner !== this.control) return;
    if (route.effect === 'pop') {
      this.close();
      return;
    }
    if (!this.active) return;
    const field = this.field;
    if (route.effect === 'composition' && this.before) {
      const { text, start, end } = this.before;
      this.before = undefined;
      field.blur();
      field.value = text;
      field.focus({ preventScroll: true });
      field.setSelectionRange(start, end);
      return;
    }
    if (
      this.before ||
      route.effect !== 'action' ||
      !action ||
      !['press', 'activate'].includes(route.event.phase)
    )
      return;
    if (action === 'submit') {
      if (!field.value.trim()) return;
      const intent = { kind: this.mode, text: field.value };
      this.history.push(intent);
      if (this.history.length > 32) this.history.shift();
      this.focus.update({ kind: 'pop' });
      this.close();
      return intent;
    }
    if (this.index === this.history.length) this.draft = field.value;
    const step = action === 'previous' ? -1 : 1;
    let i = this.index + step;
    while (i >= 0 && i < this.history.length && this.history[i].kind !== this.mode) i += step;
    if (i < 0 || i > this.history.length) return;
    this.index = i;
    field.value = this.history[i]?.text ?? this.draft;
    field.setSelectionRange(field.value.length, field.value.length);
  }
  finishFrame() {
    if (this.ended || !this.active) {
      this.before = undefined;
      this.ended = false;
      if (this.active) this.focus.composing = false;
    }
    this.field.hidden = !this.active;
    if (this.active && this.field.ownerDocument.activeElement !== this.field)
      this.field.focus({ preventScroll: true });
  }
  dispose() {
    if (this.active) this.focus.update({ kind: 'pop' });
    this.listeners.abort();
    this.close();
    this.history = [];
  }
}
