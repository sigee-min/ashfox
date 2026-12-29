import assert from 'node:assert/strict';
import {
  createUxSession,
  stepUxSession,
} from '../../../../library/sdk/three/examples/spec/ux/session';
import type { UxFrame } from '../../../../library/sdk/three/examples/spec/ux/contract';
import traces from '../../../../engine-core/tests/support/ux/traces.json';

export function replayUx(create = createUxSession, step = stepUxSession) {
  for (const host of traces.hosts) {
    const names: Record<string, unknown> = host;
    const resolve = (value: unknown) =>
      JSON.parse(JSON.stringify(value), (_, v) =>
        typeof v === 'string' && Object.hasOwn(names, v) ? names[v] : v,
      );
    const { bindings, snapshots, viewports, steps } = resolve(traces);
    const { $view: view, $command: command } = host;
    for (const { endpoint, ...control } of snapshots.initial) {
      const { revision: expectedRevision, ...address } = endpoint;
      const extra = { requestId: 44, view: 'host', kind: 'host', metadata: true };
      const snapshot = [{ ...control, endpoint: { ...endpoint, ...extra } }];
      const activate = { ...steps[0].events[1], phase: 'activate' };
      const { resource, generation } = address;
      const first = { ...steps[6].events[0], resource, generation };
      const second = { ...first, requestId: 2 };
      const tx = { view, ...address, expectedRevision };
      const commit = { ...tx, kind: 'commit', command };
      let session = create(view);
      const frame = { snapshot, viewport: viewports.wide, bindings };
      const run = (events: UxFrame<unknown>['events']) => {
        const out = step(session, { ...frame, tick: session.tick + 1, events });
        session = out.session;
        return [out.requests, out.results, session.open.map((o) => o.request.requestId)];
      };
      assert.deepEqual(run([{ ...activate, edge: 1 }]), [[{ ...commit, requestId: 1 }], [], [1]]);
      assert.deepEqual(run([first]), [[], [first], []]);
      assert.deepEqual(run([{ ...activate, edge: 2 }]), [[{ ...commit, requestId: 2 }], [], [2]]);
      assert.deepEqual(run([first]), [[], [], [2]]);
      const reconcile = { ...tx, kind: 'reconcile', requestId: 2 };
      assert.deepEqual(run([{ ...second, status: 'unknown' }]), [[reconcile], [], [2]]);
      assert.deepEqual(run([second]), [[], [second], []]);
    }
    let state = create(view);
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
