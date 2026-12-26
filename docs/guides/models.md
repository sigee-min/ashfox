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

For organic coats such as skin, feathers, or fur, import `natural_coat` from `std/core/material/natural` and provide a `coat` ramp. Its soft grain, matte roughness (`0.82`), zero metallic, and contact AO follow that ramp without baked directional lighting. For painted hardware, `enamel_coat` from `std/core/material/metal` applies clustered grain and contact AO; use `polished_trim` with a `trim` ramp for brushed exposed metal.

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
| `model` assembly   | Select the skeleton, components and assigned motions; derive solid parts from visible geometry   |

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

## Cubic model contracts

Every model preserves integer cubic box nets, rigid single-bone skinning, nearest-neighbor pixel albedo, and runtime PBR shading:

- **Primitives & connectivity**: combine `cube`, `plane`, `taper`, `wedge`, and `cylinder` freely as geometry requires. Keep all visible parts connected within `0.15u`, grounded cleanly, and free of overlapping coplanar faces or buried cubes.
- **Optional expressions**: eyes and `expression_slot` geometry are optional. When authored, keep every `expression_slot` supported within `0.5u` of its owning solid geometry and clear of occluding cubes in front of it.
- **Explicit PBR surfaces**: author base albedo and physical `roughness`/`metallic` values directly (avoid baking directional lighting into lit albedo) and let runtime PBR illuminate the model.

## Create an animated creature

Extract [the showcase project](/downloads/showcase.zip) and inspect `assets/models/climbing_gecko.ashfox` alongside `assets/models/`. Keep any multi-file modules imported by an entry together, and preserve the package/module entries when copying them into a configured project. Reusing an imported module requires its source file; the entry alone is not a complete backup.

Follow [Animation](animation.md) to assign named motions. General game bundles
list each action name, GLB `clipId` and duration in `manifest.json`. Gameplay code decides
when to play those clips. The CLI does not infer attack timing, movement states,
or sound-event bindings from animation names.

## Choose a destination

Use `format: glb` in `exports` for a general engine (runtime performance budgets are enforced on every GLB build). See
[Game assets](game-assets.md) for unit hints and runtime IDs.

For Minecraft, configure `namespace` and `modelPath` on a supported model export.
Java block rejects animation. For GeckoLib and Bedrock actors, declare
`purpose = rest;` or `purpose = aim_rest;` on a looping motion.
Target-incompatible features fail rather than being silently dropped.
See [Output formats](choose-a-format.md).

## Review before shipping

Use `render --view <name>` with declared `preview` blocks for front, side, orbit, and motion GIF views.
Then import the generated GLB into your intended viewer or engine. Inspect silhouette,
face direction, texture seams, scale and attachments. For animation, watch every
clip through a full cycle. Validation cannot certify that a model looks correct
in your game's lighting or camera.
