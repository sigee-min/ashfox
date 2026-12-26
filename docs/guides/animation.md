# Animate a model

Tell your agent what the movement should communicate: “Add a curious look
around, a slow wing stretch, and a quick greeting. Keep the feet planted.”
Ask for named clips so you can choose each movement independently.

Use `check` to find action names, and declare `preview` blocks (`clip = "NAME"; time = SECONDS;`
for still poses or `kind = gif; clip = "NAME";` for full cycles) rendered with `render --view <name>`.
For example:

```sh
npx --no-install ashfox render assets/models/tideline_heron.ashfox --view movement --output fishing.gif
```

The sections below explain the source your agent writes. A **snippet** belongs
inside an existing source file; the complete starting example is linked at the
end of this guide.

## Place the joints first

Skeleton binds use **`parent_origin` in the parent joint frame**. A root joint
uses model coordinates. For an unrotated torso at `(0u, 13u, 0u)`, a shoulder
at model `(6.5u, 19.5u, 0u)` needs `parent_origin = (6.5u, 6.5u, 0u)`.
The parent rotates or reflects this offset together with its children.
The legacy skeleton property `origin` is rejected instead of being guessed.
Keep the weapon beneath the hand's joint in the rig hierarchy and put its
origin at the grip. Preview the whole motion to check the direction of each
rotation, the hand contact, and planted feet.

## Create a motion

Declare a motion for the rig contract whose joints it animates. The rig must
allow every channel you use (`position`, `rotation`, and `scale`), and can
declare optional `limits`, `chain`, `ik_limb`, and `anchor` metadata.

**Snippet — one motion declaration:**

```text
export motion idle : CreatureRig {
  purpose = rest;
  duration = 2s;
  fps = 20;
  loop = loop;
  track head.rotation {
    key 0s = (0deg, 0deg, 0deg) linear;
    key 1s = (0deg, 3deg, 0deg) linear;
    key 2s = (0deg, 0deg, 0deg) linear;
  }
}
```

For a model that requires a resting pose, declare `purpose = rest;` on its looping motion. Use `aim_rest` for a resting pose that also checks grip alignment.

`duration` must be positive. `fps` is an integer from `1` through `240`.
Reusable rig motions are rest-space relative by default (`rest_relative = true`). Key times must be
inside the duration and strictly increasing.

### Position, rotation, and scale tracks

Track targets address `<joint>.position`, `<joint>.rotation`, or `<joint>.scale`.

**Snippet — rotation and scale:**

```text
track wing_left.rotation {
  key 0s = (0deg, 0deg, 0deg) catmullrom;
  key 0.8s = (0deg, 0deg, -18deg) catmullrom;
  key 1.6s = (0deg, 0deg, 0deg) catmullrom;
}

track root.scale {
  key 0s = (1, 1, 1) step;
  key 0.8s = (1.1, 1, 1) linear;
  key 1.6s = (1, 1, 1) linear;
}
```

Rotation values are three degree values (`vec3<degree>`), `position` values are
model-space offsets (`vec3<unit>`), and `scale` values are three positive ratio
values (`vec3<ratio>`). The target joint must declare the matching channel in
its `channels` list.

Each key must name its interpolation (`linear`, `step`, `smooth`, `ease_in`,
`ease_out`, `ease_in_out`, `cubic`, `snap`, `anticipate`, `overshoot`,
`bounce`, `elastic`, or `catmullrom`), with optional curve parameters (for
example `smooth(...)` or `overshoot(strength = 1.4)`). The interpolation curve
belongs after the value, before the semicolon; rotation channels bake with
quaternion-native SLERP interpolation.

Every export target reads the same keys. Before a track's first key the joint
holds that key's value. Closed `smooth` position and scale loops with a hold
before the first key or after the last key enter and leave that hold at zero
velocity; full-span closed loops retain their cyclic tangents. A rotation track
with a per-axis step of `120deg` or
more, or a track that mixes interpolation modes, is sampled frame by frame so
glTF, Bedrock, GeckoLib and the preview follow the declared Euler winding.
A track whose keys are all `step` is never resampled. Bedrock encodes `step`
keys exactly with `pre`/`post` values. Minecraft export rejects a rotation
track that mixes numeric and Molang keys, and a linear rotation segment too
short to follow within `0.5deg`.

Bedrock and GeckoLib may keep extra keys in large numeric linear tracks. Ashfox
limits the work spent simplifying each track and keeps the original keys in
segments it cannot fully check against the interpolation tolerance. When this
happens, the export uses the original key times for the track to avoid shifting
the retained samples.

#### Rotation sign convention (right-handed, `forward = north (-Z)`)

Ashfox uses a right-handed coordinate frame with **`+X` right**, **`+Y` up**,
and **`-Z` north (front)** (`+Z` back). Point your right thumb along the
positive axis to find positive rotation direction:

- **`+X` rotation (thumb right)**: pitches `-Z` forward parts **upward (`+Y`)**,
  hanging `-Y` limbs (arms/legs) **forward (`-Z`)**, and upward `+Y` torso/neck
  **backward (`+Z`)**.
- **`-X` rotation**: pitches upward `+Y` torso/neck **forward (`-Z`, hunch/lunge)**,
  `-Z` forward parts **downward (`-Y`)**, and hanging `-Y` limbs **backward (`+Z`)**.
- **`+Y` / `-Y` yaw (thumb up)**: `+Y` turns `-Z` forward parts left
  (counter-clockwise from above); `-Y` turns right.
- **`+Z` / `-Z` roll (thumb back)**: `+Z` tilts `+X` toward `+Y` (rolls left /
  lifts the `+X` side); `-Z` tilts `-X` toward `+Y` (rolls right / lifts the `-X` side).

Mirroring is explicit opt-in via `mirror = antiphase;` or `mirror = sync;`
(`mirrorMode`) on a `layer` block—omitting it keeps single-limb tracks
independent without auto-mirroring opposite limbs. Continuous multi-turn spins
(`360deg` / `720deg`) interpolate cleanly along the declared Euler winding.

## Procedural waves, IK, secondary physics, combat, and cues

Motions also compose higher-level animation blocks directly inside `motion`:

```text
export motion stride : CreatureRig {
  duration = 0.8s;
  fps = 30;
  loop = loop;
  wave torso.position.y = breath(0.8s, inhale = 0.5) * 0.6u;
  ik leg_l { foot_lock = 0.08s..0.4s; }
  secondary tail : chain { stiffness = 140; damping = 0.25; gravity = -12; }
  layer look {
    mode = additive;
    weight = 0.5;
    mask = [head];
    track head.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.4s = (0deg, 12deg, 0deg) linear;
      key 0.8s = (0deg, 0deg, 0deg) linear;
    }
  }
  cue 0.25s sound "footstep" at foot_l;
}
```

A `wave` requires a `breath(...)`, `flap(...)`, or `simplex(...)` call. You can
multiply the call by a scale expression. A number or arithmetic expression
alone cannot define a wave.

`ik <limb>` opts one rig `ik_limb` into the solve: `foot_lock` windows are clip
seconds inside `0s..duration`, and outside them the authored leg rotation is
kept. Layer properties include `mode = base | override | additive;`, `weight`
(`0..1`), `mask = [joint, ...]` (rig joints), and `mirror = antiphase | sync;`;
`base` and `override` layers replace only the joint channels they animate.
Declare at most one gait per layer. Choose a header (`layer walk : biped_walk { ... }`),
a block (`gait biped_walk { ... }`), or an assignment (`gait = biped_walk;`).
A `gait` layer maps its roles to rig joints with `pelvis`, `torso`, `thigh_l`,
`shin_l`, `thigh_r`, `shin_r`, `arm_l`, `arm_r` (`= none` disables one) and its
feet to rig `ik_limb`s with `foot_l` / `foot_r`. Cue times must lie within the
clip, with `start..end` ranges in order. Use `layer` blocks,
named `pose` / `at <t> pose <name>` keys, facial `expression <slot> { at 0.00s = neutral; at 1.45s..1.49s = shut via (lowered, half, slit) close 0.084s reopen 0.156s stagger 0.009s; }` swaps (backed by `expression_slot` in geometry, zero extra draw calls), combat timing ops (`squash`, `smear`,
`hitstop`, `recoil`), and timeline `cue` events (`sound`, `vfx`, `event`) baked
into `gltf.animations[i].extras.ashfoxCues`. Bedrock and GeckoLib exports lower
`sound` and `vfx` cues to `sound_effects` and `particle_effects`; `event` cues
and cue anchors they cannot carry are reported as export adaptations.

For a blink, bind all five same-size charts to the slot. Keep the pupil at the same texels. Paint the upper lid down one row, then two, then bring the lower lid up one row. Finish with a seam across the covered iris. The `lid_row`, `lid_half` and `lid_contact` stamps in `std/model/face/expressions` cover a four-pixel iris. Import the module as `lids` to use `lids.QuickLids.close` and `lids.QuickLids.reopen`, or use `SoftLids` for slower travel.

List intermediate variants in closing order after `via`. The range specifies full contact. Travel starts `close` seconds before contact and ends `reopen` seconds after it, reversing the sequence with cosine easing. Use positive travel times and a nonnegative `stagger` to delay the second panel of a pair. Use `0s` for a frontal panel. Each sweep including the delay must fit inside the clip without overlapping other entries. Leave open time around the loop join. Vary the gaps between contact ranges for irregular rests. A plain entry without `via` still selects a discrete expression. See the [gecko double blink](../showcase/assets/models/climbing_gecko.ashfox).

Within a motion, put all `at` entries for a slot in one `expression` block. A second block for the same slot fails compilation even when the time ranges are disjoint.

Authored `step` transitions hold the preceding value until the exact next key
time, even if it lies between the regular bake samples. Antiphase mirrors use
the same key timing on each side of their wrap. Hitstop freezes the authored
pose on every joint; its freeze and shake transitions use right-continuous
timing (the new state starts at the boundary). Target formats can impose their
own timestamp and interpolation precision limits. glTF rejects a STEP sampler
when retained key times collide in Float32, rather than dropping a value change
or emitting an invalid time accessor.

### Aim, reactions and two-hand equipment

Use `std/model/rig/biped` with `BipedSkeleton` or `GoblinBipedSkeleton`. Each
`aim_weight` in (0, 1] selects a rotating spine, chest, neck or head and requires
pitch and yaw limits containing zero. For example, `aim_weight = 0.3;` with
`limits { pitch = -22deg..22deg; yaw = -30deg..30deg; }` gives a spine part of
the requested turn. Bone `extras.ashfox` carries `aimWeight` and degree pairs in
`limits`. Distribute pitch about local X and yaw about local Y in the shortest
bind-relative rotation vector. Normalize the shares, clamp each axis, then
distribute independent look over neck and head within the remaining limits.
Excess is discarded. Keep roll.

Start with fresh local samples each frame. The upper mask excludes root, hips,
legs and tail. A full-body action replaces the upper layer and names the live
channels it still allows. Terminal actions suppress every channel and take
precedence over priority. Higher priority wins, with later entries winning ties.
After aim, apply hit then recoil. For each selected upper joint use a fixed local
reference (normally the glTF bind transform) and a weight from zero to one.
Add the weighted parent-local sample minus reference translation. Postmultiply
the current rotation by the shortest weighted inverse-reference times sample
rotation, then normalize. Keep scale. Remove an interrupted contribution immediately.

Mount equipment at `main_hand` or `off_hand`. Use `armor_shoulder_l`, `armor_shoulder_r`,
`armor_back` and `armor_waist` for armor. Effect sockets such as `muzzle` and `cast_point`
and support targets are excluded from equipment slots. In `std/model/prop/weapon`,
choose `SpearSkeleton`, `GreatswordSkeleton`, `StaffSkeleton`, `BowStringSkeleton`
or `RifleSkeleton` on `TwoHandRig`. Animate `support.position` to move the string.
A weapon with `hands = 2;` requires the `offhand_grip` support socket.

Use `cue 0.1s..0.8s event "hold" as grip_window;` on the owning action.
Support is active inside the union of windows or throughout an action without
windows. On interruption, remove that action's grip before evaluating its successor.
Leave an occupied hand alone. Solve the free arm last against the posed item in
grip space. Clamp reach between the difference and sum of the two segment lengths,
including the wrist socket offset. Retain the sampled arm when limits prevent a
solution. Read final world transforms for sockets and callbacks. The host owns
equipment selection and the action clock. These controls stay out of baked clips.

### Gameplay cues

Inside a motion, write `cue 0.2s..0.4s event "blade" at weapon_tip as hit_window id strike { power = 3; }`.
The quoted name selects the channel. An optional `id` names a unique occurrence within the clip.
Omit it to use declaration order. Payload fields accept numbers, strings and booleans.

Use `grip_window`, `hit_window`, `cancel_window` or `i_frame` for nonempty half-open intervals.
Split a window at the loop seam. Use one time for `projectile_release`, `reload_insert`,
`impact` or `hitstop`. Generic events also accept ranges. For example,
`cue 0.4s event "bolt" as reload_insert;` reports an insertion. The host updates inventory.
The gait solver emits one `footstep` per touchdown, including its foot and optional sound.
A `sound` or `vfx` cue names a resource and emits `sound_cue` or `vfx_trigger`.

Each exported boundary has one `phase` between zero and one. Multiply it by
`ashfoxDurationSeconds` for seconds. At equal phases, closes precede opens and then points,
in source order within each group. Playback enters zero once and crosses every boundary
after the old position through the new position, finishing phase one before the next zero.
Holding does nothing. Three.js `actor.seekLayer('base', seconds)` and Bevy `seek_layer`
reconcile windows without replaying points. Interruption closes owned windows with
`interrupt`. Only incoming clips deliver during a fade. Use positive playback speeds.

In Three.js, register `actor.onCue('*', callback)` before `actor.play('strike')`.
In Bevy, observe `AshfoxAnimationCue`. Identify each delivery by `instance`, `generation`,
`cue.clip`, `cue.cycle`, `eventId` and `cue.edge`. The host decides damage and cancellation.

### Layer a Three.js actor

Select `walk = locomotion.biped_walk` and `draw = bow.biped_bow_draw` on a
BipedRig actor, and include a BowStringSkeleton item named `bow` in the build.
Here `move` applies one local delta, and `dt` is the elapsed time in seconds.

```ts
await actor.equip('off_hand', 'bow');
actor.play('walk', { layer: 'base', travel: { mode: 'extract', consume: move } });
actor.play('draw', { layer: 'upper' });
actor.setAim(10, 3, -5, 0);
actor.setReaction('hit', [{
  joint: 'chest',
  sample: { rotation: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.2) },
}], 0.5);
runtime.update(dt, camera);
```

Call `runtime.update` once per frame. It also advances equipped items before the
support arm follows their posed socket. Copy any travel values you keep after
`consume` returns. The player reuses its delta buffer. Read `event.cue.phase`
for the normalized crossing and `event.worldPosition` and `event.worldQuaternion`
for the anchor at delivery. Replacing the action in a callback cancels its
remaining deliveries and closes its open intervals.

The player filters tracks by rig role. An explicit `mask` can narrow that set.
Aim takes yaw, pitch, look yaw and look pitch in degrees. Reaction samples
use local unit quaternions and optional local positions in metres. Supply
`reference` alongside `sample` to override the bind pose. Adjust hit and recoil
separately with `actor.setReactionWeight('hit', strength)` for strength in [0, 1].
Use `actor.stopLayer('upper')` to cancel the action and clear live controls.

A full-body play such as `actor.play('strike', { owner: { priority: 2, allow: ['hit', 'grip'] } })`
suppresses unlisted controls. A lower-priority request returns `null`. A terminal
owner suppresses all controls. Use `actor.stopLayer('full')` to release ownership.

### Move a character

A planted gait bakes an in-place pose and one `ashfoxTravel` curve in the animation
extras. Its keys use phase 0 through 1, local metres (Y up) and signed yaw in radians.
The curve includes contact intervals by joint, the initial travel axis, mean speed in
metres per second and the cycle transform. Pelvis bounce stays in the pose.

Choose one policy per play. In Three.js, use
`actor.play('walk', { layer: 'full', travel: { mode: 'host', distanceMeters: () => distance } })`
when your controller moves the actor. Supply the actual distance for this tick,
including zero when blocked. Read `actor.getLayerState('full').travel?.speed` for the
calibrated speed. Omit the distance callback for time-driven flight.

For extraction, call
`actor.play('walk', { layer: 'full', travel: { mode: 'extract', consume: move } })`.
In `move({ translation, radians })`, rotate the delta by the previous facing, resolve
collision and apply the result once. Only the incoming full or base owner contributes.
Upper layers and clips without a resolved source cannot request extraction.
Seeking and replacing a clip produce no extra delta. After teleporting, resume
from the new transform and exclude the teleport distance from host input.

In Bevy, deserialize `ashfoxTravel` as `ashfox_bevy::animation::TravelCurve`.
Use `curve.delta(previous_phase, crossed_cycles, current_phase)` with the owning
layer clock. Clamp a one-shot at phase 1. Reset the previous position on a seek,
teleport, interruption or owner change. Resolve collision in the host as above.

For motion without a walking gait, set one `travel` expression on the motion.

- `flight((0,0,0,0,0), (0.5,0,3u,-5u,0), (1,0,0,-10u,15deg))` gives absolute
  (phase, X, Y, Z, yaw) keys. Start at identity. Keep travel constant during
  stance and leave the extracted movement out of joint tracks.
- `patch(root,4u,2u,90deg,(0.25,0.75,4u,0))` uses a rectangular footprint
  centred on the joint, with width, depth and local tangent yaw. Each ordered
  interval gives start, end and signed total slip along the two rotated axes.
  Zero slip plants the patch. `residualMeters` measures the largest remaining
  horizontal error in one bake step.
- `chain_wave(tail_chain,1.5,35deg,1,false,(tail_base,0,1,1),(tail_mid,0,1,1))`
  sets wavelength in rest-chain lengths, bend amplitude, direction (1 or -1)
  and whether the base is anchored. Each load gives joint, start, end and weight.
  Mobile chains need distinct loaded points throughout the cycle to resolve yaw.

## Set loop and duration behavior

Choose one of the three accepted loop values:

| Source value         | Playback behavior                                 |
| -------------------- | ------------------------------------------------- |
| `once`               | play through the duration and stop                |
| `loop`               | wrap back to the beginning and repeat             |
| `hold_on_last_frame` | play through the duration and hold the final pose |

Keep the first and last keys intentional: for a looping idle, matching the opening and
closing pose makes the wrap look continuous.

## Assign and select motions

Declare a motion in a reusable module when several assets share it, then import
that module with an alias. Assign each motion explicitly in the asset
assembly.

**Snippet — import and assign more than one motion:**

```text
model shorebird {
  import "./animation.ashfox" as animation;
  settings { density = 16; forward = north; }
  skeleton = animation.BirdSkeleton;
  motions = [idle = animation.idle, dip = animation.dip];
  // component uses and surface bindings continue here
}
```

Each action on the left must be unique. Two actions may reference one motion.
For example, `feed = animation.dip` shares the track with `dip`. Every motion needs
a purpose and must use the same rig as the skeleton and component.
Use `walk: stride = animation.step` to check the purpose of a specific binding.

Use the action name when you declare `preview` blocks (`kind = gif; clip = "NAME";`
or `clip = "NAME"; time = SECONDS;`) and pass `--view <name>` to `render`.

## Play a standard action set

Export a model from the standard library and pass an action from its `motions` list to the actor’s `play` method. For example, `std/asset/actor/duelist` binds `attack_light` to `onehand_melee.slash`. The same action works in a preview. The sound, effect and event names belong to the motion and remain independent of the action.

| Standard model under `std/asset/`                                    | Actions to try                                                                                              |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `actor/trail_scout`                                                  | `walk`, `run`, `crouch_walk`, `jump`, `point_command`, `war_cry`                                            |
| `actor/vanguard`                                                     | `spawn`, `hit_light`, `death_front`, `death_back`, `getup`, `victory`                                       |
| `actor/duelist`, `actor/lancer`                                      | Try `attack_light` and `shield_bash` on the duelist or `spear_brace` and `twohand_slash` on the lancer.     |
| `actor/longbow_archer`, `prop/shortbow`                              | `draw` and `release` on each rig                                                                            |
| `actor/arbalist`, `actor/arcanist`                                   | Use `aim`, `fire`, `reload` on the arbalist and `staff_cast`, `channel_loop`, `area_burst` on the arcanist. |
| `actor/raider`                                                       | `sprint_frenzy`, `barricade_bash`                                                                           |
| `creature/timber_wolf`, `creature/ember_cap`, `creature/ridge_eagle` | Try `pounce`, `hop` and `glide` respectively.                                                               |
| `prop/marsh_reeds`, `furniture/spruce_chest`                         | `sway` and `lid_open` respectively                                                                          |

To build a smaller set, import only the motion modules you need in a model with a compatible rig. Bind the required actions in `motions`. The exporter writes one track per selected motion, even when two actions share it.

## Two clips on one heron

In the [showcase project](/downloads/showcase.zip), open `assets/models/tideline_heron.ashfox` and find `motions = [idle = moves.watch, fish = moves.fish]`. The three-second idle and two-second fishing cycle in `std/model/motion/wading` share the Winged rig. Follow the rotations of `neck` and `head` to see how they combine at the tip of the bill. Render `portrait` for the pose at 0.5 seconds or `movement` for a full cycle.

## Review every motion

After a source change, select each assigned clip and watch one complete cycle.
Check the opening and closing pose, the largest movement, and the motion at
native gameplay scale. Inspect both sides of the asset so mirrored parts stay
attached, and scrub the timeline to catch keys that create a sudden jump.

For a scale track, check that the part stays visible and that all three scale
components remain positive. For rotation, check pivots and attachments at the
largest angle. If the source validates but the motion looks wrong, describe
the visible problem and revise the owning track, joint binding, or rest pose;
validation alone does not certify the animation's visual quality.

## Complete source

The [complete source in the language reference](../language/model.md)
is a small animated cube with a rig, skeleton, surface, component, motion, and
asset assembly. Use it when you need a standalone starting file. The snippets
on this page are motion fragments and intentionally omit the surrounding
surface and component declarations.
