import assert from 'node:assert/strict';
import { createUxSession, stepUxSession } from '../../../../library/sdk/spec/ux/session';
import type { UxFrame } from '../../../../library/sdk/spec/ux/contract';
import traces from './traces.json';

export function replayUx(create = createUxSession, step = stepUxSession) {
  for (const host of traces.hosts) {
    const names: Record<string, unknown> = host;
    const resolve = (value: unknown) =>
      JSON.parse(JSON.stringify(value), (_, v) =>
        typeof v === 'string' && Object.hasOwn(names, v) ? names[v] : v,
      );
    const { bindings, snapshots, viewports, steps } = resolve(traces);
    let state = create(host.$view);
    for (const { tick, events, snapshot, viewport, expected } of steps) {
      const frame: UxFrame<unknown> = {
        tick,
        events,
        bindings,
        snapshot: snapshots[snapshot],
        viewport: viewports[viewport],
        reducedMotion: host.$reduced,
      };
      const { session, consumed, captures, requests, results, presentation } = step(state, frame);
      state = session;
      const { size, focus, controls, reducedMotion } = presentation;
      assert.deepEqual(
        {
          consumed,
          captures,
          requests,
          results,
          open: session.open.map((o) => o.request.requestId),
          size,
          focus,
          reducedMotion,
          controls: controls.map((c) => [c.id, c.endpoint.revision, c.value, c.states]),
        },
        { consumed: [], captures: [], requests: [], results: [], open: [], ...expected },
        `${host.$view} tick ${tick}`,
      );
    }
  }
}

if (require.main === module) replayUx();
