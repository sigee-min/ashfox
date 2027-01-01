# VFX syntax reference

Native VFX files use `ashfox 1` followed by `vfx <name> { ... }` or shared `module <name> { ... }` palette and texture modules.

Every VFX block has a closed key set: an unknown or repeated key, an unknown enum value (blend, loop, primitive, dissolve, shape, particle, easing), an unknown texture name, or an alpha `#rrggbbaa` palette color is a compile diagnostic. Palette colors are opaque `#rrggbb`; fade with `alpha` curves. Curve easings are `linear`, `ease_in`, `ease_out`, `ease_in_out`, and `snap`.

## Root contract

| Declaration / field | Contract |
| --- | --- |
| `duration` | Effect duration in seconds (for example `0.65s`) |
| `fps` | Integer playback sample rate |
| `loop` | `once` or `loop` |
| `palette` | Palette reference (`pal.Name`) or inline `palette { core = #...; mid = #...; edge = #...; smoke = #...; }` |
| `import` | Shared palette module (`import "../module/palettes.ashfox" as pal;`) |
| `preview` | Named capture views (`time`, `sheet = flipbook`, `background = dark | studio | transparent`, `size = (width, height)`) |
| `element <id> : <primitive>` | Procedural geometry element (`slash_arc`, `ribbon`, `ring`, `beam`, `dome`) |
| `emitter <id> : voxel_burst` | Deterministic particle simulation emitter |

Both `element` and `emitter` accept `emissive` and `emissive_over_life`. Each defaults to 1. The SDK multiplies linear RGB by both gains before bloom and leaves alpha unchanged. Use finite, nonnegative values. For example, `emissive = 4; emissive_over_life = 1 -> 0.25 -> 0;` starts at four times the original brightness, reaches the original brightness halfway through the element or individual particle lifetime, then fades to black. Use `alpha` on an element to fade its coverage.

## Geometric elements (`element <id> : <primitive>`)

Common properties inside `element`: `time = <start>..<end>;`, `blend = additive | blend;`, `texture <name> { ... }`, `dissolve <mode> { ... }`, `at`, `rotate`, `spin`, `scale`, `alpha`, `color = core | mid | edge | smoke;`.

- **Primitives**:
  - `: slash_arc` — `radius = inner..outer;`, `arc = startDeg..endDeg;`, `pitch`, `segments`, `tip_taper`, `crossed`
  - `: ribbon` — `points = [(x, y, z), ...];`, `width_start`, `width_end`, `profile = crossed | tube;`
  - `: flash` — `radius = 12u;` sets the half-width of a camera-facing quad. Use a separate `ring` for a ground wave. Its optional `refraction = 5;` bends the current scene by up to five screen pixels across the moving rim. Use a positive value up to eight. Native post processing admits up to four overlapping waves and skips distortion without depth.
  - `: ring` — `radius = inner..outer;`, `segments`, `bevel`, `ripple_amp`, `ripple_freq`
  - `: beam` — `from = (x, y, z);`, `to = (x, y, z);`, `width`, `style = column | lightning;`, `jagged`, `forks`, `fork_depth`, `seed`
  - `: dome` — `shape = hemisphere | sphere | cone | torus;`, `radius`, `inner_radius`, `height`, `subdiv = 1 | 2;`
- **Textures (`texture <name>`)**: a name is a `resource <name> : texture { ... }` record. A bare name resolves in the writing file, then in the standard textures (`slash_streak`, `radial_flare`, `starburst`, `ring_wave`, `magic_circle`, `stylized_smoke`); `alias.name` follows an `import`. An element without a texture block takes the record named after its primitive. A use accepts `size = (width, height)`, `seed`, `tint` and the record's params. A record holds an optional `params { ... }` block, per-texel steps over `u`, `v`, `pi` and earlier steps, and `color` and `alpha`; `resource <name> : <texture> { params { ... } }` is a variant. Scalar operations are arithmetic, comparisons, `select`, `abs`, `min`, `max`, `clamp`, `pow`, `exp`, `sin`, `cos`, `atan2`, `hypot`, `smoothstep`, `quantize`, `noise` and `fbm` (at most 8 octaves); `color` is a palette role, `mix` or `select`. One record is limited to 512 operations, and a result that is not finite is a diagnostic that names the texel.
- **Live erosion (`dissolve <mode>`)**: `voronoi`, `simplex`, `directional_wipe`, `radial_noise` (`edge_width`, `edge_glow = core | mid | edge | smoke;`, `direction`, `seed`). Seeded noise scrolls across the texel grid as the element ages. The HDR edge and Fresnel rim animate independently of the preview flipbook.

## Particle emitters (`emitter <id> : voxel_burst`)

Inside `emitter`: `time = <start>..<end>;`, `seed`, `count`, `shape` (`point`, `cone(angle, radius)`, `sphere(radius)`, `ring(radius[, inner])`, `box(x, y, z)`, `arc(sweep, radius)`; angles take `deg`, lengths take `u`, and omitted arguments use the same defaults as the bare name), `particle = voxel_cube | chip | shard | puff | cross_card;`, `speed = min..max;`, `life = min..max;`, `gravity`, `drag`, `turbulence = curl(freq, amp);`, `vortex { axis; at; strength; radial_pull; }`, `ground { at; bounce; friction; }`, `size_over_life`, `color_over_life`, `velocity_stretch`, `spin_speed`, and `blend = additive | blend;`. `time` is the emission window: particle `i` of `count` is born in the i-th equal slice of `start..end` (seeded jitter), so emission is continuous across the window; `start..start` is a single burst. The window must lie inside `0..duration` (the build rejects one that does not). Each particle lives its full authored `life` and `size_over_life` / `color_over_life` follow that life: with `loop = once` a life that runs past the clip end is cut there, and with `loop = loop` the overflow wraps to `t = 0` so the seam is continuous (a looping emitter's maximum `life` must not exceed `duration`). `size_over_life` is exported as a linear scale track, so shrink and grow curves survive in the `.glb`.

Use `particle = chip;` for tapered splinters and `particle = voxel_cube;` for block debris. Both follow a 3D rotation track. Use `texture timber_grain { seed = 151; }` or `texture stone_grit {}` inside the emitter to sample a pack texture with the effect palette. The life colors tint these texels. A `ground` block allows one rebound before the fragment settles. Its size curve keeps running.

For a one-shot cube or chip burst, `secondary = collision(2);` emits two smaller fragments at the first contact with the authored ground plane. Use `secondary = death(2);` for a burst at each parent’s death. Choose 1 to 8 children. They inherit the material, have half the size and lifetime, and cannot emit children. The budget reserves all possible children. The clip cuts off remaining motion. Bedrock drops secondary bursts with a warning.

`puff` blends four soft frames over the particle lifetime. `shard` and `cross_card` stay camera-facing too. Set `frame_size = 128;` for a close view. Each emitter accepts an integer from 64 to 128, defaulting to 64. Each puff frame has a one-texel border on every side, so its two-by-two sheet uses `4 × (2 × (frame_size + 2))²` bytes.

See [VFX creation and review](../guides/vfx.md) for authoring workflow, flipbook capture, and delivery details.

## Impact responses

Set `"impacts": "combat/hits"` on a `game_assets` pack to select the declared module
`./hits` of package `combat`. Bind `sfx.tap` and `fx.spark` in the same pack’s `assets`
as sound and VFX IDs. The host supplies the weapon and surface keys.

```ashfox impacts
ashfox 1 module hits {
  budget { impact = 4; }
  layer tap {
    sound = "sfx.tap"; category = Impact; gain = 0.6; pitch = -10cents;
    cooldown_ticks = 2; priority = 1; concurrency = 2;
  }
  response quiet { sounds = silent; }
  response knock { sounds = [tap]; }
  response spark {
    sounds = [tap]; effect = "fx.spark"; hitstop_ticks = 2;
    flash = ((1, 0.6, 0.2), 50, 2); shake = (0.2, 3);
  }
  impact blade { surface = stone; speeds_mps = [(0..2, quiet, knock), (2..6, knock, spark)]; }
  impact blade { surface = wood; speeds_mps = [(0..6, quiet, knock)]; }
}
```

Each tuple gives a speed interval in metres per second and its two endpoint responses.
Intervals must meet at the same speed and response. Speeds outside the table clamp
to the nearest endpoint. Gain blends linearly. The closer endpoint supplies the effect,
flash (linear RGB, lumens, ticks), hitstop and shake (amplitude, ticks). Ties use the
higher speed. At 4 m/s a blade on stone produces a spark. Wood never sparks.

Use `silent` for deliberate silence. List layers in playback order and budget both
ends of a blend per category (`sfx`, `impact`, `foley`, `ui`, `ambience`). Set
`variant = "name";` inside a layer for a fixed pick. Omit it for seeded variation.
To share a layer or response, export it and refer to it as `alias.name` after importing
its module. A row can require a model socket with `socket = ("model.hero", "tip");`.
The pack checks the socket against that model. The event supplies the attachment.

Three.js loads the table with `await runtime.loadImpacts()`. In Bevy request
`ImpactMatrix` by the pack’s `manifest.json` path. Reading the catalog alone fetches
neither the table nor the referenced media.

### Footsteps

Add one policy to the root impact module. The standard pack uses
`footsteps footstep { water = shallow_water; reach_m = 0.065; intensity = 0.72; seed = 77; slack_ticks = 4; }`.
The name after `footsteps` selects an action in the same table. Supply a row for
the water key and each solid material you want to hear. Use a quoted decimal
for an indexed terrain layer. For example, a cork floor can use
`impact footstep { surface = cork; speeds_mps = [(0..2, quiet, knock)]; }`
with the responses above. Keep hitstop and shake off walking responses.

Use an actor with a foot anchor and a sound-bearing Footstep point. Event-only
contacts stay silent. In Three.js, give the world your own collision and update the
runtime. In Bevy, use a fixed actor and insert `SpatialWorld` with its allowance.

```ts
const harbor = await runtime.loadWorld('harbor', { ground });
```

Here `ground` is a `SpatialWorld` that you step with `frame()` and dispose yourself.
Bind an actor’s own collider there under `actor.root.uuid`, so its feet ignore it.
Each crossing checks for a solid top within the sole tolerance above or below the
anchor. Water over that top selects the water row. Speed is resolved root travel per
second relative to the support at the contact. The seed advances with the clip in
Three.js and by the fixed tick in Bevy.

Three.js measures the travel between two updates. Seeking, stopping or a new parent
starts a new measurement. After a teleport call `actor.update(0)`, so the distance
does not count as travel.

In Three.js, `runtime.impacts.onFootstep` reports `contact`, `silent`, `airborne`,
`unbound` or `unknown`. In Bevy observe `Add<PlayImpact>` for accepted contacts,
check `ImpactPlayback.silent` after delivery, and observe `FootstepMiss` for airborne feet, absent rows
or incomplete collision data. No extra sound binding is needed.

### Play one contact

Load the response table during setup. Submit accepted hits after UI input consumption
and combat resolution. Advance the event clock once per fixed step, including steps
with no hits. In Three.js the clock follows `runtime.update` at 120 ticks per second
until your first `runtime.impacts.advance`. The standard physical responses use 120 ticks per second. At that rate
the medium pause lasts 42–58 ms and the heavy pause lasts 75–90 ms. Light hits
leave motion alone. A missing table drops the hit. Keep nearby media resident for
immediate onset. Loads may start through the deadline tick, then expire.

In Three.js, pass a loaded world for lighting. Use a fresh camera pose after computing
aim. Keep the handle until the impulse ends and sample it each step.

```ts
import { impactControls } from './examples/gameplay/combat';

await runtime.loadImpacts();
const strike = { weapon: 'blade', surface: 'stone', speed: 9, intensity: 1, seed: 17 };
runtime.impacts.bindings.set('sound:contact', { ...strike, slack: 4 });
runtime.impacts.advance(tick, 120, paused);
const hit = runtime.playImpact({
  ...strike, instance: 'sword', generation: 1, eventId: 'tip', occurrence: 0,
  tick, deadline: tick + 4, point: [0, 1, 0], normal: [0, 0, 1], attachment: 'world',
}, world);
if ('event' in hit) {
  const { simulationScale, offset } = impactControls(hit, { hitstop: true, shake: 0.7, reducedMotion });
  stepParticipants(dt * simulationScale);
  camera.translateX(offset.x);
  camera.translateY(offset.y);
}
```

Use either the bound point or the direct call for a given contact. Bound points
replace the ordinary cue and reach `runtime.feedback.onPlay` with the same stop
handle. Call `hit.stop()` on cancellation and `runtime.impacts.release('sword', 1)`
when the generation ends. A late completion sets `hit.late`. For a following
attachment, pass its resolved object as the third argument.

In Bevy, mount `AshfoxEffects` and optional `audio::AshfoxSounds` with the same
manifest. Add `AshfoxImpactLights` to the look camera. Set `Impacts.matrix` to
the loaded handle. Submit in fixed dispatch and read `ImpactPlayback` after
delivery in Update. Despawn the returned entity to cancel. Observe `ImpactExpired` for late layers.

```rust
use ashfox_bevy::{gameplay::entities::EntityTick, impact::*};
use bevy::prelude::*;

fn strike(world: &mut World, emitter: Entity) -> Result<Entity, ImpactDrop> {
    let contact = Contact {
        weapon: "blade".into(), surface: "stone".into(), speed: 9.,
        intensity: 1., seed: 17, slack: 4,
    };
    let tick = world.resource::<EntityTick>().0;
    play_impact(world, PlayImpact {
        emitter, event_id: "tip".into(), occurrence: 0, tick, contact,
        point: Vec3::Y, normal: Vec3::Z, cue: None, target: None,
    })
}
```

For a posed hit, insert the contact in `Impacts.bindings` under
`(CueKind::Sound, "contact".into())`. Use `examples/combat/mod.rs` and call `sample_impact(playback, tick as f64, true, 0.7, reduced_motion)`
for the participant scale and camera-local XY offset in metres. Add the rotated
offset to the fresh view translation. Apply the strongest overlapping impulse once.
Leave projection, aiming, audio, effects, network and the fixed clock unchanged.
