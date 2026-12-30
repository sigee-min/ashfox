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
`bounce`, `elastic`, or `catmullrom`). Write the curve after the value and before
the semicolon. Rotation channels bake with quaternion-native SLERP interpolation.

Curve arguments are positional ratios. `anticipate(0.35)` and `overshoot(1.4)`
each take one optional strength. Omitting it gives `anticipate` a strength of
`0.35` and `overshoot` a strength of `0.25`. For `cubic(0.25, 0.1, 0.25, 1)`,
the arguments are the two control points in `x1, y1, x2, y2` order. Omit any
trailing values to use the defaults shown. All other curves take no arguments.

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
named `pose` / `at <t> pose <name>` keys, facial `expression <slot> { at 0.00s = neutral; at 1.45s..1.49s = shut via (lowered, half, slit) close 0.084s reopen 0.156s stagger 0.009s; }` swaps (bound to a cube `patch`, zero extra draw calls), combat timing ops (`squash`, `smear`,
`hitstop`, `recoil`), and timeline `cue` events (`sound`, `vfx`, `event`) baked
into `gltf.animations[i].extras.ashfoxCues`. Bedrock and GeckoLib exports lower
`sound` and `vfx` cues to `sound_effects` and `particle_effects`; `event` cues
and cue anchors they cannot carry are reported as export adaptations.

Bind a motion as `ambient` to play its patch tracks automatically. Each instance starts at a different phase. An explicit clip selects its own variants while it owns the slot. The ambient motion keeps advancing and resumes at its current phase. Omit the binding to disable automatic changes. `std/model/face/expressions` has a resting blink for each standard rig, such as `biped_rest`, the quicker `biped_rest_lively` and `quadruped_rest`. Bind your own motion instead to change the intervals.

For a blink, keep the pupil at the same texels across equal-size variants. Lower the upper lid one row at a time and close with a seam. Import `std/model/face/expressions` as `lids` for `lids.QuickLids.close` and `lids.QuickLids.reopen`, or use `SoftLids` for slower travel. `std/model/face/portrait` paints a person's face on the skull and `std/model/face/creature` has eyes for jellies, birds, mammals, hounds, horses, drakes and arthropods. Both take the size of the head, the position of the drawing and your palette.

List intermediate variants in closing order after `via`. The range specifies full contact. Travel starts `close` seconds before contact and ends `reopen` seconds after it, reversing the sequence with cosine easing. Use positive travel times and a nonnegative `stagger` to delay the second patch of a pair. Use `0s` for a frontal patch. Each sweep including the delay must fit inside the clip without overlapping other entries. Leave open time around the loop join. Vary the gaps between contact ranges for irregular rests. A plain entry without `via` still selects a discrete expression. See the [gecko double blink](../showcase/assets/models/climbing_gecko.ashfox).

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

Declare playback masks in the rig. For example,
`mask sight { joints = (mount, barrel); priority = 2; weight = 0.5; mode = additive; }`
binds two joints. Masks run in ascending priority and then ID order. The default
`override` interpolates toward the sample. `additive` applies a bind-relative delta.
The root bone carries the resolved masks. Reserve `full` for exclusive playback.

Define `profile march : biped_walk { stride = 4u; }` on the rig and select it with
`layer steps : march {}`. Use `reference_length` to scale a profile against the
evaluated leg length. A declaration such as `skeleton Scout : Walker from Standard`
compares the evaluated joints with a reference skeleton on the same rig.

Any rotating joint can participate in aim, look or both. Set `aim_weight` and
`look_weight` independently in (0, 1] and supply pitch and yaw limits containing zero.
For example, use `limits { pitch = -22deg..22deg; yaw = -30deg..30deg; }`.
Bone `extras.ashfox` carries `aimWeight`, `lookWeight` and the degree pairs.
Normalize each distribution independently. Apply pitch about local X and yaw
about local Y, then clamp look to the remaining range. Preserve roll.

A full-body action names the live channels it allows. Terminal actions suppress
all channels. Higher priority wins, with later entries winning ties. After aim,
apply named reactions in ID order. Use a fixed local reference for each affected
joint and a weight from zero to one.
Add the weighted parent-local sample minus reference translation. Postmultiply
the current rotation by the shortest weighted inverse-reference times sample
rotation, then normalize. Keep scale. Remove an interrupted contribution immediately.

For a standalone skinned wearable, use `profile = prop;` and bind the geometry
to the joints it follows, such as the feet, forearm or chest. Keep the complete
skeleton and leave unused grip sockets empty. No grip anchor or locomotion clip
is required. A main grip anchor declares a handheld item and conflicts with
armour piece metadata. In a mixed prop, bind the weapon to its held joint or
connect it to the grip so only the weapon contributes to the forward tip check.

Mount equipment at `main_hand` or `off_hand`. Use `armor_shoulder_l`, `armor_shoulder_r`,
`armor_back` and `armor_waist` for armor. Effect sockets such as `muzzle` and `cast_point`
and support targets are excluded from equipment slots. In `std/model/prop/weapon`,
choose `SpearSkeleton`, `GreatswordSkeleton`, `StaffSkeleton`, `BowStringSkeleton`
or `RifleSkeleton` on `TwoHandRig`. Animate `support.position` to move the string.
A weapon with `hands = 2;` requires one socket with `role = support;`. Its name is
authored by the item. Bind each actor grip to a three-joint `chain` and name its
assisting grip with `assist`. Separate grip pairs can solve independently.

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
When omitted, the ID counts only occurrences with the same kind, semantic, name and anchor. Payload fields accept numbers, strings and booleans.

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

The player filters tracks by the selected rig mask. An explicit `mask` can narrow that set.
Aim takes yaw, pitch, look yaw and look pitch in degrees. Reaction samples
use local unit quaternions and optional local positions in metres. Supply
`reference` alongside `sample` to override the bind pose. Adjust hit and recoil
separately with `actor.setReactionWeight('hit', strength)` for strength in [0, 1].
Use `actor.stopLayer('upper')` to cancel the action and clear live controls.

A full-body play such as `actor.play('strike', { owner: { priority: 2, allow: ['reaction:hit', 'grip'] } })`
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
| `prop/marsh_reeds`                         | `sway`                                                                          |

To build a smaller set, import only the motion modules you need in a model with a compatible rig. Bind the required actions in `motions`. The exporter writes one track per selected motion, even when two actions share it.

### Ground a slime, a mushroom and four-footed creatures

Select `creature/timber_wolf` and the four models under `creature/classic/` below from `std/asset/`. Use the file stems as game pack IDs. They need no equipment. With Three.js imported as `THREE`, a runtime and a world, step this example on a clear floor. The bear's paw pads start 0.1 units above its model origin. The host sets that floor offset once. In a game, resolve each step against obstacles and let the runtime tick once per frame.

```js
const inputs = [
  ['shard_slime', ['compress', 'jump', 'land', 'charge', 'split']],
  ['dusk_cap', ['shake', 'spores', 'burrow', 'emerge']],
  ['timber_wolf', ['gallop', 'pounce', 'bite']],
  ['frost_bear', ['gallop', 'pounce', 'bite', 'swipe']],
  ['bay_courser', ['gallop', 'pounce']],
];
const trace = [];
for (const [id, actions] of inputs) {
  const actor = await runtime.spawn(id, { world });
  if (id === 'frost_bear') actor.root.position.y = -0.1 / 16;
  actor.onCue('*', ({ name, time, cue, reason, worldPosition }) => {
    trace.push({ id, name, time, edge: cue.edge, reason, worldPosition });
    if (name === 'hide' || name === 'show') actor.root.visible = name === 'show';
  });
  for (const action of actions) {
    const timeScale = id === 'frost_bear' ? 0.8 : id === 'bay_courser' ? 1.1 : 1;
    const travel = ['jump', 'charge', 'gallop', 'pounce'].includes(action)
      ? {
          mode: 'extract',
          consume({ translation }) {
            const step = new THREE.Vector3(...translation);
            actor.root.position.add(step.applyQuaternion(actor.root.quaternion));
          },
        }
      : undefined;
    const playing = actor.play(action, { layer: 'full', transitionDuration: 0, timeScale, travel });
    const duration = (action === 'gallop' ? 0.5 : playing.getClip().duration) / timeScale;
    const frames = Math.ceil(duration * 60);
    for (let i = 0; i < frames; i++) actor.update(duration / frames);
  }
  actor.dispose();
}
```

Read times in clip seconds. Face the target before moving. Let each full-body action finish unless its `cancel_window` admits input. On a forced stop, close any active attack or emission on the interrupt edge. The host owns damage, contact sounds and spawning.

- **Shard slime** — Hold `compress` to its final pose. Play `jump` from that pose, then `land` at `touchdown` (0.60 s, one metre forward). Keep the actor at its accepted position. Test `ram` against the moving front edge during `charge`. On `separate` at 0.70 s in `split`, replace the parent with two children on opposite sides of the reported base.
- **Dusk cap** — Shake until `vent_ready`, then emit at the moving `cap_apex` while `spores` is open (0.40–0.667 s). Burrowing reports `dig` and then `hide` as the vent goes underground. Keep ticking the hidden actor. Emergence reports `show` at 0.10 s and `plant` at 0.633 s.
- **Wolf, bear and horse** — The gallop plants rear left, rear right, front left and front right. Use the extracted stride for each build. The shared leap (`pounce`) lifts at 0.30 s and plants all four feet at 0.90 s after 1.5 m. Sweep the nose during `fangs` for the wolf and bear, and the right forepaw during the bear's `rake`. The horse has neither attack. The gait carries the `pawstep` scuff. The leap and jaw carry `pounce_leap` and `bite_snap` even on a miss.

### Fly, breathe and dodge the tide idol

Select `ember_kite`, `reef_drake` and `tide_idol` from `std/asset/creature/classic/` as game pack entries. Use each file stem as its ID. Both flyers carry a built-in `mouth` effect socket. Only select `breath` for a head with a matching outlet. The idol fights unarmed.

With Three.js imported as `THREE`, run this sequence on a clear floor. It steps one actor at a time and records the emission origin on every active frame. In live play, update each actor once per frame and resolve requested travel against the world.

```js
const runs = [
  ['ember_kite', ['takeoff', 'hover', 'glide', 'breath', 'land']],
  ['reef_drake', ['takeoff', 'glide', 'hover', 'breath', 'land']],
  ['tide_idol', ['watch', 'sweep', 'slam']],
];
const trace = [];
for (const [id, actions] of runs) {
  const actor = await runtime.spawn(id, { world });
  let emitting = false;
  actor.onCue('*', ({ name, cue, time, reason, worldPosition }) => {
    trace.push({ id, name, edge: cue.edge, time, reason, worldPosition });
    if (name === 'exhale') emitting = cue.edge === 'open';
  });
  for (const action of actions) {
    const travel = ['takeoff', 'glide', 'land'].includes(action)
      ? {
          mode: 'extract',
          consume({ translation }) {
            const delta = new THREE.Vector3(...translation);
            actor.root.position.add(delta.applyQuaternion(actor.root.quaternion));
          },
        }
      : undefined;
    const playing = actor.play(action, { layer: 'full', transitionDuration: 0, travel });
    const seconds = playing.getClip().duration;
    const steps = Math.ceil(seconds * 60);
    for (let i = 0; i < steps; i++) {
      actor.update(seconds / steps);
      if (emitting) {
        const origin = actor.anchors.mouth.getWorldPosition(new THREE.Vector3());
        trace.push({ id, origin });
      }
    }
  }
  actor.dispose();
}
```

- **Flight** — Start folded. At `liftoff` (0.4 s), the feet release and the downstroke lifts the actor one metre. Switch between `hover`, `glide` and `breath` at cycle boundaries. Glide advances three metres per cycle. Start `land` one metre above a clear surface, stop at `touchdown` (0.6 s) and let the wings fold through recovery. Keep the planted root still. The `ready` window admits another input.
- **Breath** — Aim before the wind-up. Emit along the mouth's local negative Z only while `exhale` is open (0.6–1.5 s). Follow the socket through the head sweep. Accept a voluntary stop during `break_off`. On any close, including an interruption, stop emitting immediately.
- **Idol** — Leave `watch` at a cycle boundary. Sweep the left club through `lash` (0.633–0.867 s). On `warning` (0.067 s), show the four slam targets. In model units they are (±13, 0, −9) in front and (±12, 0, 9) behind. Negative X is left. The 0.1 s windows `crush_hand_l`, `crush_hand_r`, `crush_rear_r` and `crush_rear_l` open at 1, 1.1, 1.2 and 1.3 s respectively. Test each club at its reported anchor, once per victim per window. Allow a new input during `ready`. The host owns damage, contact sounds and cleanup on interruption.

### Chain a cut or catch a parry

Choose models under `std/asset/folk/melee/` as game pack entries. Use each file stem as its asset ID in the examples. Bind a smaller list in `motions` to ship a subset. A standing action pairs an upper clip with its weight shift on the base layer. When moving, keep the gait on the base layer and check reach again. Start a full-body action on its own.

With a game runtime and its world, run the following Three.js example on a manually stepped clock. In a game, let the runtime advance the actor once per frame. Queue input until after cue delivery. The actor owns its equipment clock.

```js
const actor = await runtime.spawn('fencer', { world });
const open = new Set();
const plant = {
  attack_light: 'cut_pivot',
  combo_slash_2: 'return_pivot',
  attack_heavy: 'cleave_plant',
  thrust: 'lunge',
  parry_deflect: 'parry_brace',
};
actor.onCue('*', ({ name, cue }) => {
  if (cue.edge === 'open') open.add(name);
  if (cue.edge === 'close') open.delete(name);
});
function playCut(action) {
  actor.play(plant[action], { layer: 'base', transitionDuration: 0 });
  actor.play(action, { layer: 'upper', transitionDuration: 0 });
}
function press(action) {
  if (!open.has(action)) return false;
  playCut(action);
  return true;
}
function frames(count) {
  for (let i = 0; i < count; i++) actor.update(1 / 30);
}
playCut('attack_light');
frames(16);
press('combo_slash_2');
frames(16);
press('attack_heavy');
frames(31);
actor.play('walk', { layer: 'base' });
```

Expect one opening each of `cut`, `return_cut` and `cleave`. Waiting 18 frames before the first press misses the link. Start `thrust` alone for `pierce`. For each hit window, test the swept weapon against targets and record each victim once per generation and event ID. Use the current equipment length. The fencer's point is 14 units from the grip.

The clips carry the sounds of the movement itself, such as the swing, a cry, a footstep or a pickup. Declare those sounds from `std/sound` in the workspace to hear them. The host plays the contact sound when its own test reports a hit or a parry.

### Grip a heavy weapon

```js
const fighter = await runtime.spawn('polefighter', { world });
const sword = await fighter.equip('main_hand', 'greatblade');
sword.root.rotation.x = -Math.PI / 2;
fighter.play('turn_step', { layer: 'base' });
fighter.play('greatsword_spin', { layer: 'upper' });
```

These tools extend along local +Y. The quarter turn aligns them with the weapon joint's −Z axis. In Bevy set the same rotation on `AshfoxSocketAttachment.local_transform`, enable `controls.grip` and use `schema.layer("base")` and `schema.layer("upper")`. Leave the off hand free. Sample the mounted item's `muzzle` for the point and `support_rail` for support on `TwoHandRig`. Use the head volume for an axe or hammer. Keep the spin on its own base to turn in flight.

| Equipment  | Upper input      | Base input    | Expected opening |
| ---------- | ---------------- | ------------- | ---------------- |
| greatblade | twohand_slash    | driving_pivot | great_cut        |
| greatblade | greatsword_spin  | turn_step     | whirl            |
| greatblade | greatsword_guard | stationary    | block            |
| war_spear  | spear_thrust     | lunge         | spear_point      |
| war_spear  | spear_sweep      | driving_pivot | reap             |
| long_axe   | axe_chop         | driving_pivot | axe_edge         |
| maul       | hammer_slam      | hammer_plant  | hammer_face      |

For a standing guard stop the moving base. Return to `twohand_idle` or `spear_brace` after a strike. Use the `dodge` cancel interval to leave recovery early. Only the roll itself grants an invulnerability window.

### Use a shield or short blades

On the fencer, call `playCut('parry_deflect')`, advance nine frames and test `open.has('shield_bash')`. If true, play `shield_bash` on the upper layer. Expect `parry` to close before the link and one `shield_impact` opening on the forward punch. Block with `shield_guard` while `block` is active. The host decides whether a blow forces `guard_break`, which emits `guard_broken` and exposes the actor before recovery. Return to `shield_idle`. This actor carries its own shield and sword.

| Model       | Input                                                                      | Expected windows                     |
| ----------- | -------------------------------------------------------------------------- | ------------------------------------ |
| twin_blades | Play alternating_flurry on upper                                           | right_cut, left_cut, right_point     |
| twin_blades | Start cut_pivot on base with cross_cut on upper                            | scissors, once for the paired blades |
| infiltrator | Play crouch on base with dagger_stealth on upper, then lunge with backstab | stab after the draw                  |

Measure the twin blades from `weapon` along local −Z for 10 units and from `left_hand` along local −Y for 12 units. The dagger reaches 8 units along the weapon's −Z axis. Check stealth, distance and facing in the game. Use the `dodge` interval to interrupt recovery. Stop the old base when switching from a stance to a full-body action.

### Roll, take a hit and recover

The `sentinel` selects `idle`, `walk`, `run`, `sprint`, `crouch`, `crouch_walk`, `strafe_left`, `strafe_right`, `retreat` and `roll`. The compact `outrider` selects walking, sprinting, a left strafe and head and arm hits. Both use the same rig. An upper hit can play over a running base.

```js
import * as THREE from 'three';

const guard = await runtime.spawn('sentinel', { world });
guard.play('walk', { layer: 'base' });
guard.play('hit_left', { layer: 'upper' });
```

Choose `hit_front`, `hit_back`, `hit_left` or `hit_right` by incoming direction, or `hit_head`, `hit_torso` or `hit_arm` for local damage. Expect one `flinch` at the struck joint. The clips author additive layers against rest. To keep an existing upper attack on the same joints, use the player's hit reaction control with a sampled local transform and remove it on interruption. Use `stagger` on the full layer for a heavy hit.

Play `knockdown` on the full layer. Expect `ground` on landing. Accept `getup` while the matching window is open and blend into walking after `plant` and the rise. If the player stays down, the final pose holds. For lethal hits use `death_front` or `death_back` instead. These terminal falls hold and have no recovery input.

```js
guard.play('roll', {
  layer: 'full',
  travel: {
    mode: 'extract',
    consume(delta) {
      const move = new THREE.Vector3().fromArray(delta.translation);
      guard.root.position.add(move.applyQuaternion(guard.root.quaternion));
      guard.root.position.z = Math.max(0, guard.root.position.z);
    },
  },
});
```

This example places a wall at Z = 0 for an actor facing north. The host consumes the entire request even when it rejects the step. Unobstructed travel is 1.5 m. `evade` opens at 0.2 s and closes at 0.7 s. `recover` permits an early exit from 0.82 to 0.96 s. On Bevy enable `extract_travel`, take the delta once per update and apply the same collision rule.

### Work with a tool or an empty hand

```js
const worker = await runtime.spawn('worker', { world });
const pick = await worker.equip('main_hand', 'pickaxe');
pick.root.rotation.x = -Math.PI / 2;
worker.play('driving_pivot', { layer: 'base', transitionDuration: 0 });
worker.play('mining', { layer: 'upper', transitionDuration: 0 });
```

On `chip`, check the pick head against the block once. With `long_axe`, play `woodcutting` over the same pivot and check the trunk on `chop`. Both tools need a free support hand. Repeat the pair for another stroke or return to `walk`. A `stop` window allows an early exit.

For fishing, equip `fishing_rod` with the same rotation and stand still. Play `cast_line` on upper. Launch the lure from the rod tip on `release`. Start the `reel` loop when the player winds in. Expect one `take_up` per turn. The host owns the free line, lure and catch.

With empty hands, run `pickup` on full and collect on `take`. Play `interact_use` on upper to press a switch on `activate`. The `apothecary` carries a flask. Play `consume_item` on upper and apply the potion on `drink`. Check range and inventory in the host before acting on any of these events.

## Aim, reload and give aid

Use the file stems under `std/asset/folk/shooter/` as game pack IDs. Select a row and include both entries. The character owns the action clock. The item moves its mechanism on the same input. The host owns ammunition, cadence, projectiles, collision and treatment.

| Character and item                               | Host input and expected results                                                                                                                                                                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ranger` with `kestrel` pistol or `osprey` rifle | Start `fire` from `ads` or `hip_fire` from `hip_ready`. Start `cycle` on the item. Expect `muzzle` on frame 1 and `eject` at the item's `port` on frame 2. Play `reload` then `chamber` on both for an empty change.             |
| `breacher` with `breaker` pump shotgun           | Fire once, then `pump` on both. Expect `eject` on frame 9 and `chambered` on 14. Play `insert_shell` once per accepted input. Expect one `shell` at frame 12. Stop after the current round or cancel before seating it.          |
| `marksman` with `spire` precision rifle          | Fire once, then play `bolt_cycle` on both. Expect `eject` on frame 13 and `chambered` on 20. Use `reload` for a magazine change.                                                                                                 |
| `responder` with `signal_charge`                 | Set the item's root Y to −1.5/16 m in the hand. Play `pull_pin` until `pin`, finish the reach and loop `hold`. On button up start `throw` over `lunge`. Detach at `release` on frame 11 and spawn the projectile at `main_hand`. |
| Empty-handed `responder` or shorter `sapper`     | Play `self_care` or face a nearby ally and play `aid_ally`. Check the target again on `care` at frame 21 or 24 respectively. Return to movement.                                                                                 |

The following Three.js example starts a moving reload. Run `runtime.update(dt, camera)` once per frame. Keep the off hand free. Listen on the weapon for self-loading ejection and on the actor for manual ejection. Include the sound assets for the selected cues in your pack.

```ts
const ranger = await runtime.spawn('ranger', { world });
const rifle = await ranger.equip('main_hand', 'osprey');
if (!rifle) throw Error('Missing osprey');
const upper = { layer: 'upper', transitionDuration: 0 } as const;
const events: string[] = [];
ranger.onCue('*', e => events.push(e.name));
rifle.onCue('eject', e => events.push(e.name));
ranger.play('walk', { layer: 'base', transitionDuration: 0 });
ranger.play('reload', upper);
rifle.play('reload', { transitionDuration: 0 });

const kick = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.055);
function shoot() {
  ranger.play('fire', upper);
  rifle.play('cycle', { transitionDuration: 0 });
  ranger.setReaction('recoil', [{ joint: 'chest', sample: { rotation: kick } }], 0);
}
function pulse(secondsSinceShot: number) {
  const weight = Math.max(0, 1 - Math.abs(secondsSinceShot * 30 - 3) / 2);
  ranger.setReactionWeight('recoil', weight);
}
```

Use a held `low_ready`, then `shoulder` and `ads` after `aligned`. Start `draw` with the item ready to attach at `equip`. From low ready, detach at `stow` during `holster` or replace the item at `swap`. Play `tactical` over `sprint` and `lean_left` or `lean_right` over `crouch`. Hold the peek after `peek` and blend back to `ads`. For a standing `shove`, pair with `lunge` and test contact only during the hit window. The host supplies contact sounds.

All frame numbers use 30 fps. During `reload`, `release_grip` frees the hand at frame 4. `remove` occurs on 10 and `magazine` on 30. The `cancel` windows span [11, 27) and [31, 42). Stop both actions together and reconcile the visible item with the last accepted insert. Only `reload_insert` commits a round or magazine. Keep gait running during a hit. Apply a short chest reaction on the hit channel and fade its weight to zero.

For automatic fire on `osprey`, restart `fire` and `cycle` at each accepted shot, for example every six frames. Replace the recoil weight with a new pulse. Use `dry` alone when empty. Return to the starting hold after frame 12. On Bevy use `schema.layer("upper")` and `schema.layer("base")`, enable `controls.grip` after each upper action starts or restarts and after replacing an attachment, and align the item by the inverse of its `grip` frame (−4/16 m on Y). Feed the same local rotation and pulse into `controls.reactions["recoil"]`.

Both views use the same HumanBody pose. After updating, transform (0, −4, 0)/16 m through `head_mount` and pass that point to `GameplayView` as the first-person eye. Mask the owner's head and face in that view. Keep the torso, arms and equipment visible. Use a 0.05 m near plane and a vertical field of view of 75° for carry or 60° for ADS at 16:9. Recompute the offset if you change the head.

In ADS the ray from the eye through `sight` continues through `muzzle`. Read the item's posed muzzle and local −Z for shots. To look down during `reload`, `chamber`, `insert_shell`, `pump` or `bolt_cycle`, measure the vertical drop from the eye to `main_hand` in model units (16 per metre). Subtract `clamp((drop - 3.5) / 4.5, 0, 0.6)` radians from the view pitch. The offset fades as the weapon returns to aim. During `swap` the replacement reaches its two-handed hold at frame 15 and stays there through frame 21.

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

### Drive a snail, scorpion and snake

Choose entries under `std/asset/creature/` and use the filename stems as game pack IDs. Each model binds its selection in `motions`. The joints come from the family rig. No external equipment is needed.

| Model                                    | Input and response                                                                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gastropod/snail`, `gastropod/slug`      | Loop `crawl` on base and `explore` on upper. Replace exploration with `flinch` to fold the feelers. Only the snail carries a shell for `ram`, `withdraw` and `emerge`.     |
| `arthropod/scorpion`, `arthropod/spider` | Start in `guard`. Choose `walk`, `turn` or lateral `scuttle`. Play `bite` on upper over the stepping base. Use full for `lunge` and the scorpion’s tail `sting`.           |
| `serpentine/snake`, `serpentine/worm`    | Switch between `watch` and `crawl`. Stop to `strike`. The snake also curls into `coil` and returns with `extend`. The worm binds four trunk rings and the snake binds six. |
| `serpentine/tentacle`                    | Start in `watch`. Keep the holdfast fixed for `sweep`. Pair `coil` with `extend`. The tentacle has no traveling crawl or biting jaw.                                       |

Run this Three.js example with a manually stepped runtime and world. In a game let the runtime advance each actor once per frame. The example extracts the 7u forward leap for `strike` on level ground.

```js
const snail = await runtime.spawn('snail', { world });
const scorpion = await runtime.spawn('scorpion', { world });
const snake = await runtime.spawn('snake', { world });
const events = [];
for (const actor of [snail, scorpion, snake]) {
  actor.onCue('*', ({ name, cue, time, anchor }) => events.push([name, cue.edge, time, anchor]));
}
function play(actor, action, frames) {
  actor.stop();
  actor.play(action, { layer: 'full', transitionDuration: 0 });
  for (let i = 0; i < frames; i++) actor.update(1 / 120);
}
play(snail, 'withdraw', 72);
play(snail, 'emerge', 120);
scorpion.play('walk', { layer: 'base', transitionDuration: 0 });
scorpion.play('bite', { layer: 'upper', transitionDuration: 0 });
for (let i = 0; i < 96; i++) scorpion.update(1 / 120);
play(scorpion, 'sting', 120);
play(snake, 'coil', 120);
play(snake, 'extend', 120);
snake.play('strike', {
  layer: 'full',
  transitionDuration: 0,
  travel: {
    mode: 'extract',
    consume({ translation: [, up, forward] }) {
      snake.root.translateY(up).translateZ(forward);
    },
  },
});
for (let i = 0; i < 120; i++) snake.update(1 / 120);
```

Expect `sheltered` at 0.60 s, then `exposed` at 0.60 s of emergence. Hold the withdrawn pose until you start emergence. Likewise wait for `coiled` before extending and `extended` before striking. Both state changes take one second. Attack times below are seconds from each start. Read the posed anchor on the impact cue. Stop or replace an attack during the `recover` cancel window, or let it return to rest. Clear active contacts on close, including a forced stop.

| Attack   | Hit window | Impact       | Cancel window |
| -------- | ---------- | ------------ | ------------- |
| `ram`    | 0.55–0.68  | `mouth` 0.60 | 0.80–1.00     |
| `bite`   | 0.34–0.48  | `bite` 0.36  | 0.60–0.80     |
| `lunge`  | 0.36–0.49  | `bite` 0.40  | 0.65–1.00     |
| `sting`  | 0.56–0.65  | `venom` 0.60 | 0.82–1.00     |
| `strike` | 0.54–0.66  | `fang` 0.60  | 0.76–1.00     |
| `sweep`  | 0.47–0.59  | `fang` 0.52  | 0.78–1.00     |

For movement, request extraction on the traveling base or full action. Rotate each local translation by the current heading and apply it once before adding the yaw delta. In Bevy consume `EntityPose.travel` at `EntityStep::Movement`. Keep the chain wave on full and use full for a sting so the tail participates. The host decides collision, damage and interruptions. Movement sounds are already timed in the clips.

In Three.js and Bevy, fixed players keep the final pose of a `hold_on_last_frame` action until replacement, cancellation or removal. Play `emerge` to leave `withdraw` and `extend` to leave `coil`. A `once` action releases on the tick after its last sample. Use interrupted closes only to clear contact because the anchor may already be at rest.
