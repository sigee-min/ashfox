# Create a model

A model source describes geometry, its surface, a rig/skeleton and the final asset
assembly. Add motion declarations for animated assets. Use the same source for a
general GLB or an appropriate Minecraft exporter.

## Start from a static prop

Start from `docs/showcase/assets/models/tideline_heron.ashfox`, `docs/showcase/assets/models/climbing_gecko.ashfox`, or the [starter download](/downloads/starter.zip).
Inspect built-in standard-library modules with `ashfox library std list model` or `ashfox library std list core`.
From your asset folder:

```sh
npx --no-install ashfox check marker.ashfox
npx --no-install ashfox build marker.ashfox --json
npx --no-install ashfox render marker.ashfox --output marker-front.png
```

The GLB is the model for your engine; the PNG is an observation of it. Static
props do not need an idle animation. No workspace is required.

## Reuse a chart style

Inside a model or module, write `import "std/core/material/metal" { worn_steel, brass };`
to bind both names directly. With `import "std/core/material/metal" as metal;`, use
`metal.worn_steel` instead. A style can extend one parent, up to three styles in a chain.

```text
style clean : worn_steel { pattern ao = none; }
style bright : clean { pattern gradient { to = fill.light; axis = y; } }
```

Inside a texture, `chart rim : bright { roughness = 0.3; }` overrides one field.
Styled charts default to box layout. Use `chart badge : bright { layout = flat;}` for a plane.
A pattern replaces the inherited pattern of that kind in place. Use `fill.shadow`,
`fill.base` and `fill.light` in paint fields to sample the final ramp.

For skin and wings, import `natural_coat` from `std/core/material/natural` and
provide a `coat` ramp. Its soft grain, edge tones and underside shadow follow
that ramp. Metallic stays at zero. For painted hardware, `enamel_coat` from
`std/core/material/metal` bevels the existing color. The edge pattern skips
faces narrower or shorter than three texels. Use `polished_trim` with a
`trim` ramp for exposed metal.

For a single finish, write `surface paint { ... }` and `requires surface skin: paint;`.
The compiler infers the chart layout and binary coverage for masked charts. For
interchangeable finishes, declare a shared `surface contract` and name it after
each surface's colon. Contract coverage defaults to `opaque`.

## Understand what to edit

| Declaration        | Change it to…                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `rig contract`     | Define attachment joints and allowed motion channels                                                         |
| `skeleton`         | Position joints in the rest pose                                                                             |
| `surface contract` | Define texture charts and their required coverage                                                            |
| `surface`          | Choose palette, PBR `roughness`/`metallic`, raster detail and material behavior                              |
| `component`        | Create `cube`, `plane`, `taper`, `wedge`, `cylinder`, and `expression_slot` geometry bound to bones/surfaces |
| `motion`           | Animate supported joint channels and facial `expression` schedules                                           |
| `model` assembly   | Select the skeleton, components and assigned motions; auto-fit physics `colliders` from `settings.profile`   |

Every source begins with `ashfox 1`. File extensions are `.ashfox`.
Model lengths use `u`, pixel dimensions use `px`, times use `s`, and angles use
`deg`. Read [Model language syntax](../language/model.md) for complete
sources and legal values. Use [Dimensions and pixel detail](precision-modeling.md)
for shared design variables and exact resize relationships.

## Reference examples by profile

| Profile    | Example                                                | What it demonstrates                          |
| ---------- | ------------------------------------------------------ | --------------------------------------------- |
| `creature` | `docs/showcase/assets/models/tideline_heron.ashfox`    | Paired idle and fishing clips on one skeleton |
| `creature` | `docs/showcase/assets/models/climbing_gecko.ashfox`    | Separate finish module and mirrored limbs     |
| `creature` | `docs/showcase/assets/models/gliding_ray.ashfox`       | Fin motion around local pivots                |
| `prop`     | `docs/showcase/assets/models/orchard_automaton.ashfox` | Articulated harvesting mechanism              |
| `prop`     | `docs/showcase/assets/models/clockwork_tram.ashfox`    | Movement above a rigid carriage               |

Standard library kits under `std/model/` also provide `rig/{biped,quadruped,winged,winged_quadruped,slime,mushroom}`, `motion/{humanoid/*,quadruped,winged,monster_cute,nature}`, `armor/{helm,cuirass,shield}`, `weapon/{sword,axe,bow,staff,shield,polearm,dagger}`, and `nature/{foliage,rock}` — inspect them via `ashfox library std list model`.

## Creature art direction (Do / Don't)

Use `ashfox library std list model` (`std/model/rig/*`, `std/model/anatomy/*`, `std/model/face/*`) as your craft baseline so every creature preserves heroic Hytale-grade voxel proportions:

| Rule                        | DO                                                                                                                                                                                                                         | DON'T                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Silhouette & primitives** | Sculpt organic anatomy with hierarchical `cube` volumes, subtle `15deg`–`22.5deg` rotations, and thin `plane` accents (`cheek_tuft`, `tail_plume`, `crest_plume`, feather fringes, fins).                                  | Never place large 45° `wedge` blocks on creature muzzles, snouts, jaws, chests, or boots/shoes.                                                  |
| **Specialty primitives**    | Reserve `taper` for horns, claws, weapon tips, and cuffs; `wedge` for axe blades, pauldrons, armor horns, and roofs; `cylinder` for potions, pillars, shields, barrels, and wheels.                                        | Never use a bare `cylinder` for a furry or feathered tail.                                                                                       |
| **Eyes & expressions**      | Keep eye centers at `38%–64%` (`45%–55%` ideal) of skull height, and set `placement = lateral_pair` on `expression_slot` for birds, griffins, and dragons.                                                                 | Never place eyes above `68%` skull height (forehead googly eyes) or crowd avian/griffin eyes onto the front face.                                |
| **Rig & limb fidelity**     | Match the rig to real anatomy (`std/model/rig/winged_quadruped` for 4-legged winged beasts, `quadruped` for 4-legged beasts, `biped` for humanoids) with 4 grounded feet on quadrupeds and multi-segment articulated legs. | Never amputate legs, wings, or joints just to squeeze a creature onto the wrong rig, and never collapse wings into flat horizontal T-pose stubs. |
| **PBR albedo headroom**     | Keep metallic (`>= 0.6`) base albedo luminance `>= 0.42` so steel/gold gleam under studio IBL, and keep matte (`< 0.2`) surfaces below `0.94` luminance.                                                                   | Never author dark charcoal (`L < 0.42`) high-metallic steel blades or blown-out pure-white (`L > 0.94`) matte chests.                            |

## Create an animated creature

Extract [the showcase project](/downloads/showcase.zip) and inspect `assets/models/climbing_gecko.ashfox` alongside `assets/models/`. Keep any multi-file modules imported by an entry together, and preserve the package/module entries when copying them into a configured project. Reusing an imported module requires its source file; the entry alone is not a complete backup.

Follow [Animation](animation.md) to assign named motions. General game bundles
list exported clip names and durations in `assets.json`. Gameplay code decides
when to play those clips. The CLI does not infer attack timing, movement states,
or sound-event bindings from animation names.

## Choose a destination

Use `format: glb` in `exports` for a general engine (runtime performance budgets are enforced on every GLB build). See
[Game assets](game-assets.md) for unit hints and runtime IDs.

For Minecraft, configure `namespace` and `modelPath` on a supported model export.
Java block is static; GeckoLib and Bedrock actor delivery require an idle clip.
Target-incompatible features fail rather than being silently dropped.
See [Output formats](choose-a-format.md).

## Review before shipping

Use `render --view <name>` with declared `preview` blocks for front, side, orbit, and motion GIF views.
Then import the generated GLB into your intended viewer or engine. Inspect silhouette,
face direction, texture seams, scale and attachments. For animation, watch every
clip through a full cycle. Validation cannot certify that a model looks correct
in your game's lighting or camera.
