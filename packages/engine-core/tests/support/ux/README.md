# Shared interaction traces

Run `node -r ./scripts/tests/tsRegister packages/engine-core/tests/support/ux/replay.ts`
from the repository root. Native Three.js tests can call `replayUx(createUxSession, stepUxSession)`
with the emitted SDK exports. Each host starts fresh and runs the entire sequence.

In a Rust test, load `traces.json` with `include_str!` and `serde_json::Value`. For each host,
replace each matching whole string value in the trace with the corresponding host value once.
Keep keys unchanged. Read the named snapshot and viewport for each row, use the shared bindings
and host `$reduced`, and pass events to a single native session in array order. Use camelCase
field names, unsigned integers for ticks, edges, generations, revisions and request IDs,
and an internally tagged enum with tag `kind` for events and requests.

Compare the complete ordered consumed IDs, capture changes, requests and terminal results.
Project open decisions to their request IDs in submission order. Compare logical size,
focus, reduced motion and the controls in paint order as `[id, revision, value, states]`.
An omitted effect list or open list means empty. These are test inputs and observations,
with no game save or asset format.

## Session semantics

- Give each lifetime a distinct view ID. Use unique control IDs and one binding per action.
  Supply one committed snapshot per strictly increasing fixed tick. Keep action edge numbers
  increasing across devices within that view. Preserve the number when replaying an edge.
  A duplicate has no effects. Each consumed entry corresponds to one handled edge in order.
- Convert viewport points to safe logical coordinates by subtracting left and top and dividing
  by scale. Clip to the inset rectangle. Positive axes go right and down. All rectangles include
  their top and left edges and exclude right and bottom. The last matching control wins.
  A disabled control blocks hits behind it. Send pointer positions on both press and release.
  Without a position the action addresses focus. Move updates hover independently.
- Capture belongs to one device and action. Overlapping edges are consumed while captured.
  A release must still hit the same enabled endpoint at the original revision. Push saves
  focus, pop restores a live enabled identity, and blur suspends focus until resume. Changing
  generation breaks identity. Losing capture never commits a gesture.
- The host supplies the command payload and validates every involved endpoint atomically.
  The session serializes requests per primary resource generation. The host matches a receipt
  by view, request ID, resource and generation. Pending leaves it open. Unknown emits one
  read-only reconciliation request with the original identity. Deliver the authoritative
  outcome under that identity. Only a fresh edge after settlement can submit another mutation.
  Report stale decisions against a refreshed snapshot. A terminal receipt is delivered once
  even if the control has disappeared. Only the committed snapshot changes displayed values.
- After disposal, keep stepping the returned session with host results until open decisions
  drain. It cannot regain focus or capture. Skins map enabled, selected, checked, value,
  reduced motion and ordered transient states to their own sprite bindings.
