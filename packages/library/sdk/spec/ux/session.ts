import type {
  UxSession,
  UxStep,
  UxFrame,
  UxAnchor,
  UxControl,
  UxEndpoint,
  UxEvent,
  UxResult,
  UxMutation,
  UxRequest,
  UxState,
  UxResource,
} from './contract';

export function createUxSession<Command>(view: string): UxSession<Command> {
  return {
    view,
    tick: -1,
    edge: -1,
    nextId: 1,
    mode: 'active',
    focus: null,
    stack: [],
    capture: null,
    pointer: null,
    open: [],
  };
}

function uxSameResource(a: UxResource, b: UxResource) {
  return a.resource === b.resource && a.generation === b.generation;
}

function uxMatches(anchor: UxAnchor | null, control: UxControl) {
  if (!anchor || anchor.id !== control.id) return false;
  const a = anchor.endpoint;
  const b = control.endpoint;
  return uxSameResource(a, b) && a.slot === b.slot && a.target === b.target;
}

function uxAnchor({ id, endpoint }: UxControl): UxAnchor {
  return { id, endpoint };
}

function uxFrame<C>(previous: UxSession<C>, frame: UxFrame<C>) {
  const { tick, snapshot, viewport } = frame;
  if (!Number.isSafeInteger(tick) || tick <= previous.tick) throw new RangeError('UX tick');
  const {
    scale,
    insets: [left, top, right, bottom],
  } = viewport;
  if (!(scale > 0 && Number.isFinite(scale))) throw new RangeError('UX scale');
  const width = Math.max(0, (viewport.width - left - right) / scale);
  const height = Math.max(0, (viewport.height - top - bottom) / scale);
  const hit = ([px, py]: readonly [number, number]) => {
    const x = (px - left) / scale;
    const y = (py - top) / scale;
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    for (let i = snapshot.length - 1; i >= 0; i--) {
      const control = snapshot[i]!;
      const [u, v, w, h] = control.bounds;
      if (x >= u && y >= v && x < u + w && y < v + h) return control;
    }
  };
  const session = { ...previous, tick, stack: [...previous.stack], open: [...previous.open] };
  const consumed: string[] = [];
  const captures: UxStep<C>['captures'][number][] = [];
  const requests: UxRequest<C>[] = [];
  const results: UxResult[] = [];
  const live = (anchor: UxAnchor | null) => snapshot.find((c) => c.enabled && uxMatches(anchor, c));
  const pending = (c: UxControl) => session.open.some((o) => uxSameResource(o.request, c.endpoint));

  function drop(kind: 'release' | 'cancel') {
    if (session.capture) captures.push({ kind, owner: session.capture });
    session.capture = null;
  }

  return {
    session,
    consumed,
    captures,
    requests,
    results,
    drop,
    hit,
    width,
    height,
    live,
    pending,
    frame,
  };
}

type UxWork<C> = ReturnType<typeof uxFrame<C>>;

function uxResolve<C>({ session, requests, results }: UxWork<C>, event: UxResult) {
  const { view, requestId, status } = event;
  const index = session.open.findIndex(
    ({ request }) =>
      request.view === view && request.requestId === requestId && uxSameResource(request, event),
  );
  if (index < 0) return;
  const decision = session.open[index]!;
  if (status === 'unknown') {
    if (!decision.reconciling) {
      session.open[index] = { ...decision, reconciling: true };
      const { command: _, ...transaction } = decision.request;
      requests.push({ ...transaction, kind: 'reconcile' });
    }
    return;
  }
  if (status === 'pending') return;
  session.open.splice(index, 1);
  // A receipt only settles its own transaction. Never write it into the committed model.
  results.push(event);
}

function uxMutation<C>(
  session: { view: string; nextId: number },
  { resource, generation, revision, slot, target }: UxEndpoint,
  command: C,
): UxMutation<C> {
  return {
    kind: 'commit',
    view: session.view,
    requestId: session.nextId++,
    resource,
    generation,
    ...(slot === undefined ? { target } : { slot }),
    expectedRevision: revision,
    command,
  };
}

export { uxMutation };

function uxCommit<C>({ session, pending, requests }: UxWork<C>, control: UxControl, command: C) {
  if (pending(control)) return;
  const request = uxMutation(session, control.endpoint, command);
  session.open.push({ request, reconciling: false });
  requests.push(request);
}

function uxAction<C>(work: UxWork<C>, event: Extract<UxEvent, { kind: 'action' }>) {
  const {
    session,
    frame: { bindings },
    pending,
    hit,
    live,
    consumed,
    drop,
    captures,
  } = work;
  const { device, action, phase, point } = event;
  const binding = bindings.find((b) => b.action === action);
  const owner = session.capture;
  if (!binding && !owner) return;
  const control = point ? hit(point) : live(session.focus);
  if (!owner && !control) return;
  consumed.push(action);
  if (owner) {
    if (device !== owner.device || action !== owner.action) return;
    if (phase === 'cancel') drop('cancel');
    if (phase !== 'release') return;
    if (!binding || !control?.enabled || !uxMatches(owner, control)) return drop('cancel');
    drop('release');
    uxCommit(work, control, binding.command);
    return;
  }
  if (!binding || !control?.enabled) return;
  if (phase === 'activate') uxCommit(work, control, binding.command);
  if (phase === 'press' && !pending(control)) {
    session.focus = uxAnchor(control);
    session.capture = { ...session.focus, device, action };
    captures.push({ kind: 'take', owner: session.capture });
  }
}

function uxRoute<C>(work: UxWork<C>, event: UxEvent) {
  const { session, drop } = work;
  if (event.kind === 'result') return uxResolve(work, event);
  if (session.mode === 'disposed') return;
  if (event.kind === 'action') {
    if (event.edge <= session.edge) return;
    session.edge = event.edge;
    if (session.mode === 'active') uxAction(work, event);
    return;
  }
  if (event.kind === 'blur' || event.kind === 'dispose') {
    drop('cancel');
    session.pointer = null;
    session.mode = event.kind === 'blur' ? 'blurred' : 'disposed';
    if (event.kind === 'dispose') {
      session.focus = null;
      session.stack = [];
    }
    return;
  }
  if (event.kind === 'resume') {
    session.mode = 'active';
    return;
  }
  if (session.mode !== 'active') return;
  uxActiveEvent(work, event);
}

function uxActiveEvent<C>({ session, drop, frame: { snapshot }, live }: UxWork<C>, event: UxEvent) {
  switch (event.kind) {
    case 'move':
      session.pointer = { device: event.device, point: event.point };
      return;
    case 'disconnect':
      if (session.capture?.device === event.device) drop('cancel');
      if (session.pointer?.device === event.device) session.pointer = null;
      return;
    case 'push':
    case 'focus': {
      const control = snapshot.find((c) => c.enabled && c.id === event.control);
      if (!control) return;
      if (event.kind === 'push') session.stack.push(session.focus);
      drop('cancel');
      session.focus = uxAnchor(control);
      return;
    }
    case 'pop': {
      if (!session.stack.length) return;
      drop('cancel');
      const restored = live(session.stack.pop()!);
      session.focus = restored ? uxAnchor(restored) : null;
    }
  }
}

/** One call per committed fixed step. Pointer positions and safe insets are in viewport
 * pixels. Bounds use logical pixels relative to the safe top left. Last painted wins. */
export function stepUxSession<C>(previous: UxSession<C>, frame: UxFrame<C>): UxStep<C> {
  const work = uxFrame(previous, frame);
  const { session, consumed, captures, requests, results } = work;
  const { drop, hit, width, height, live, pending } = work;
  const { snapshot, events } = frame;
  const focused = live(session.focus);
  session.focus = focused ? uxAnchor(focused) : null;
  if (
    session.capture &&
    live(session.capture)?.endpoint.revision !== session.capture.endpoint.revision
  )
    drop('cancel');
  for (const event of events) uxRoute(work, event);
  const focus = session.mode === 'active' ? (session.focus?.id ?? null) : null;
  const hover = session.pointer && hit(session.pointer.point);
  const controls =
    session.mode === 'disposed'
      ? []
      : snapshot.map((control) => {
          const states: UxState[] = [];
          if (control.enabled && control === hover) states.push('hover');
          if (uxMatches(session.capture, control)) states.push('pressed');
          if (control.id === focus) states.push('focused');
          if (pending(control)) states.push('pending');
          return { ...control, states };
        });
  return {
    session,
    consumed,
    captures,
    requests,
    results,
    presentation: {
      size: [width, height],
      focus,
      controls,
      reducedMotion: frame.reducedMotion ?? false,
    },
  };
}
