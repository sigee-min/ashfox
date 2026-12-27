'use strict';

const assert = require('node:assert/strict');
const traces = require('../../../../bevy/examples/ux/grid/traces.json');

module.exports = function replayGrid({ createSlotGrid, stepSlotGrid }) {
  let grid = createSlotGrid('grid');
  const extra = { requestId: 44, view: 'host', kind: 'host', metadata: true };
  for (const [tick, row] of traces.steps.entries()) {
    const snapshot = traces.snapshots[row.snapshot].map((key) => {
      const slot = traces.slots[key];
      return { ...slot, endpoint: { ...slot.endpoint, ...extra } };
    });
    const events = tick === 6 ? [...row.events, traces.steps[5].events[0]] : row.events;
    const step = stepSlotGrid(grid, { ...traces.frame, ...row, tick, snapshot, events });
    grid = step.grid;
    const { controls, ghost, cards } = step.presentation;
    const held = ghost?.quantity ?? 0;
    const sum = (slots) => slots.reduce((n, s) => n + s.quantity, 0);
    assert.equal(sum(controls) + held, sum(snapshot));
    assert.deepEqual(
      [
        held,
        step.requests,
        step.consumed,
        step.captures.map((c) => c.kind),
        controls.find((c) => c.selected)?.id ?? null,
        step.results.map((r) => r.status),
      ],
      row.expected,
      `tick ${tick}`,
    );
    if (row.cards)
      assert.deepEqual(
        cards.map((c) => c.bounds),
        row.cards,
      );
  }
};
if (require.main === module) module.exports(require('./index'));
