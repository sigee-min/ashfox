# Fixed gameplay steps

This page describes Bevy. A Three.js host schedules its own steps and calls
`actor.play`, moves `actor.root` and then calls `runtime.update(seconds)`.

The host chooses the fixed period in seconds. A tick starts at one. Bevy runs one
`FixedUpdate` per period. Catch-up repeats the entire sequence below, including
callbacks, before the next tick. Never drive a managed player from a render update.

1. Drain the frozen command queue in submission order. Reserve an ID before
   loading. A new spawn replaces the old generation and starts loading.
   Reservations return immediately. Status reads the last committed tick, so
   an uncommitted handle has no live entry yet. Only a matching loading
   generation accepts a completion. Release stale
   deliveries. Removal also cancels loading. A failed load ends removed.
   Eviction suspends the logical actor and its equipped subtree, including
   clocks, drawing, events and collision. Resume keeps the same generation.
2. The host chooses transitions. Play replaces an interruptible action at equal
   or higher signed 32-bit priority. Actions default to interruptible and
   inherit the clip's loop setting. Explicit cancel stops even a locked action. A failed
   play leaves the current action intact. Gameplay actions use the full layer.
   `loop` repeats. `once` releases at the next boundary after its final sample,
   leaving that tick's sockets and cues available. `hold_on_last_frame` retains
   the final pose and sockets until successful replacement, cancel or removal.
   Its clock stops, so cues, windows and travel finish only once. Explicit
   repeat overrides select `loop` (true) or `once` (false). Restore released
   targets to their pre-action transforms before sampling a successor.
   A sparse successor writes only its own tracks. The host must explicitly
   request a carrying loop. Equipment grip follows the new owner's clock.
   Each actor uses its own player and its existing cue cursor.
3. Run Movement once per resident active instance. Freeze one regional revision
   and query epoch for this tick, reset the query budget and refit with zero
   prediction horizon. Advance the epoch whenever revision, residency, motion,
   placement or pose changes. Use the prior absolute frame, generation-checked collider
   ID, fixed delta and player LocalTravel if extracted. Otherwise the host supplies
   velocity. Support ID and rotational chord belong to host intent. Incomplete
   queries preserve the last accepted pose. Sample the final pose
   and propagate sockets parent first. Equip requires a live socket and an
   acyclic parent chain. Detach preserves world pose. Removing a parent detaches
   its direct children. Publish dynamic collision before dispatch.
4. Dispatch in spawn order, preserving each player's crossing order. Identify
   a crossing by instance, play generation, clip, cycle, event ID and edge.
   Preserve player phase, payload and reconciliation reason. HitWindow, Footstep,
   VfxTrigger, SoundCue, CancelWindow, IFrame, ProjectileRelease and ReloadInsert
   use the same cue path. Resolve the anchor after posing, or the root if absent.
   The interval is the fixed slice in simulation seconds. The player supplies
   clip-local time and open, close or point. A pose is in absolute metres,
   +Y up, with basis columns. Callbacks enqueue work for the next tick.
   Close outstanding effects on removal or suspension. No synthetic hits on resume.

Simulation owns previous and current world frames. Copy borrowed values before
retaining them. Interpolate only presentation copies using the remainder fraction.
Order systems with `EntityStep` sets Commands, Movement, Pose, Publish,
Dispatch. Reserve with `AshfoxInstanceMap::spawn` and enqueue with `command`.
The returned `AshfoxInstance` key and owner are the logical ID and generation.
Read `EntityOutcome` and `EntityCue` messages in Dispatch. A system can issue
commands from either reader. A suspended generation retains its clock. On
resume the cursor continues after any boundary that was already delivered.

## Bevy

Use `spawn_gltf_instance` for each client root. Read its `AshfoxInstance` component
and wait for the active outcome. For a server, `map.adopt(key, entity)` accepts
the same components on a prebuilt root. Bind the native graph, player and
`AshfoxSocketMap`, then send `Ready`. Prepare the shared graph before the first
fixed sample so Bevy has threaded it in PostUpdate. For example, given the
three active handles, issue commands from FixedFirst.

```rust
use ashfox_bevy::{AshfoxInstance, AshfoxInstanceMap, SocketId, gameplay::entities::*};
use EntityCommand::*;

fn inputs(map: &mut AshfoxInstanceMap, tick: u64, a: &AshfoxInstance,
          b: &AshfoxInstance, sword: &AshfoxInstance) {
    match tick {
        1 => for actor in [a, b] { map.command(actor, Play(EntityAction::new("walk"))); },
        42 => {
            map.command(sword, Equip(a.clone(), SocketId::new("main_hand").unwrap()));
            map.command(a, Play(EntityAction::new("slash")));
        }
        50 | 74 => map.command(b, Resident(tick == 74)),
        96 => map.command(a, Play(EntityAction::new("walk"))),
        _ => {}
    }
}
```

In `EntityStep::Movement`, query `(&AshfoxInstance, &EntityPose, &mut Transform)`.
Move each `movable` root once, for example by subtracting `0.72 * dt` from
the scouts' z coordinates for 42 ticks. Use `pose.travel` instead for extracted
motion. Attach `EntityCollider` to participate in the shared `SpatialWorld` dynamic
set. The schedule owns that set and refits it at zero prediction. For a serial
motor, borrow `Res<SpatialWorld>`, `Local<SpatialScratch>` and
`ResMut<SpatialAllowance>` as a `SpatialReader`. Pass `world.epoch()` to
`CapsuleControl::step` and exclude the actor key. Parallel batches need separate
scratch and shares split in stable actor order from the same frame allowance.
Join before the next refit. `EntityPose::view` takes the fixed
overstep fraction. Apply the result only to a separate presentation copy.
The host owns decisions about damage, support and persistence.

## Shared trace

The one-second clip in `timeline.json` drives A and B on independent clocks.
The tool follows A from x = 1 to 1.25. The hit callback queues eviction for
tick 3. Suspension closes the window and hides the tool for one sample.
Resume advances A to 1.375 without reopening the hit. Cancelling B closes its
window. Replacement releases the tool at 1.375. A late completion for the
second generation cannot activate the third. The new action starts at tick 7.
The release sample checks a one-shot with a moving hand socket. One tick after
completion the action is empty and the hand is back at its original x = 2.
