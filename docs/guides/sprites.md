# Create item sprites and tiles

Sprite sources produce deterministic square PNGs (`64×64`, `128×128`, or `256×256`, default `128×128`) rasterized via 4×4 supersampled analytical SDFs for items, seamless tiles, icons, UI panels (`ui_9slice`), FPS reticles (`crosshair`), HUD bars (`hud_bar`), and soft-alpha decals (`decal`), with a pure-CPU quality audit and 4-panel `preview inspect { sheet = inspect; }` sheet.

## Build a complete sprite

Save this complete source as `gem.ashfox` outside an ancestor workspace:

```ashfox
ashfox 1
sprite gem {
  import "std/sprite/finish" as finishes;
  preview inspect { sheet = inspect; }
  export resource amethyst : material { ramp { mode = auto; base = #9c60cc; preset = gem; } }
  export resource prism : material { ramp { mode = auto; base = #df9cf8; preset = emissive; } }
  export resource stone_base : material { ramp { mode = auto; base = #767c8a; preset = stone; } }
  profile = item;
  canvas = (128px, 128px);
  capsule base_rock {
    from = (36px, 92px); to = (92px, 92px); radius = 14px;
    material = stone_base;
    shade { form = round; light = top_left; contrast = 2; }
    grain { mode = clustered; amount = 1; seed = 7; }
  }
  polygon spire {
    points = [(44px, 88px), (48px, 28px), (64px, 16px), (80px, 28px), (84px, 88px)];
    material = amethyst;
    shade { form = facet; finish = finishes.gem; light = top_left; contrast = 3; specular = 2; }
    pattern gradient { axis = y; to_material = prism; dither = false; }
    grain { mode = soft; amount = 1; seed = 13; }
  }
  star glint_star {
    at = (58px, 32px); outer_r = 10px; inner_r = 3px; points = 4;
    material = prism;
    shade { form = flat; }
    grain { mode = none; amount = 0; seed = 1; }
  }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
```

```sh
npx --no-install ashfox check gem.ashfox
npx --no-install ashfox render gem.ashfox --view inspect --output gem-sheet.png
npx --no-install ashfox build gem.ashfox --json
```

Use the export directory from the response containing `gem.png`. Delivery (`build`) verifies `audit.passed === true` (`score >= 75`, target `>= 85`).

## Compose with OKLCH ramps, shapes, patterns, and outlines

- **Direct SDF shapes & `part`**: Compose silhouettes directly with 4×4 supersampled `rect` (with optional `radius` or `chamfer`), `ellipse`, `circle`, `capsule`, `polygon`, `line`, `blade`, `arc`, `ring`, `star`, `bezier`, and `badge` blocks or reusable compound `part` masks, shaded with `flat`, `round`, `bevel`, `cylinder`, or `facet` light forms and an optional `finish`, such as `metal`, `blade`, `glass`, `gem`, `emboss`, `gold` or `panel` from `std/sprite/finish`.
- **Interior clipping (`clip_to`)**: Clip liquid fills, heraldry, or minimap paths cleanly inside any prior layer silhouette with optional `inset`.
- **OKLCH ramps**: `ramp { mode = auto; base = #...; preset = ...; }` automatically generates continuous hue-shifted ramps around the unchanged base (warmer highlights, cooler shadows) across 10 presets (`warm`, `cool`, `metal`, `gem`, `wood`, `stone`, `organic`, `cloth`, `emissive`, `vivid`).
- **`sel_out` & `inner_rim`**: `outline` draws smooth distance-field selective outlines (`strength = 1..3`) and subtle top-left interior rim highlights without flat black borders.
- **Seamless tiles (`profile = tile`)**: Use `fill` and `pattern` layers (`brick`, `plank`, `voronoi`, `blotch`, `stripe`, `gradient`, `dither`, `crack`) which wrap toroidally across canvas edges. Stripe periods must divide the canvas along the stripe axis (both dimensions for diagonals). Brick widths must divide the canvas width, and brick and plank heights must divide the canvas height. Staggered bricks require an even number of rows. Linear tile gradients rise toward the center and return to their starting value at the opposite edge.

Start with `docs/showcase/assets/sprites/wayfinder_dial.ashfox`, `seed_pouch.ashfox`, `reed_mat.ashfox`, `stitched_panel.ashfox` (`ui_9slice` with `slice = (18px, 18px, 18px, 18px)`), `shell_badge.ashfox` (`icon`), and the built-in sprite standard library (`ashfox library std list sprite`, including `std/sprite/ui/*` and `std/sprite/decal/*`). Keep project-specific shared sprite modules under `assets/module/` when shared across multiple sprites in a workspace.

Without a `finish`, `form = flat` renders an unlit midtone (omit `light`, `contrast`, and `specular`, which are rejected there), and so does `contrast = 0` on lit forms. On lit surfaces (a non-flat form, or any form with a finish), set `light` to aim the lighting, `contrast` (0–3) for tonal separation, and optional `specular` (0–2, default 0) for highlight strength. A finish keeps its own reflections at the lowest settings, and `form` adds relief on top of it, with `flat` using the finish alone.

`bevel` and `cylinder` require two distinct `axis` points to orient the relief; capsules, lines, and blades can derive these points from their endpoints. A finish with `spine` also accepts `axis` on the other forms (`flat`, `round`, `facet`) to place and orient the ridge. Optional `bevel_width` adjusts the edge or ridge width in pixels when the finish declares `spine`, `bevel`, or `band`. To tune a look, declare your own `export resource name : finish` as described in the [sprite syntax reference](../language/sprites.md#shading-and-grain).

## Review pixels and audit craft

```sh
npx --no-install ashfox render gem.ashfox --view inspect --output gem-sheet.png
npx --no-install ashfox check gem.ashfox
```

Declaring `preview inspect { sheet = inspect; }` renders a 512×512 4-panel sheet on the CPU (no browser needed):

- **Items / icons / decals**: `1x + scaled preview`, `silhouette`, `value (luminance)`, and `palette + audit score`.
- **Tiles**: `1x tile`, `3×3 seamless repeat`, `value (luminance)`, and `palette + audit score`.

See [observation controls](observe.md) for `stage` (`final`, `silhouette`, `shade`, `grain`) and `scale` previews, and [Minecraft packs](minecraft-packs.md) or [game assets](game-assets.md) for pack binding.

## Register world flora cells

The leaf blends from yellow to green along the y-axis. A narrow capsule draws the central vein. Save this 64×64 sprite as `assets/sprites/flora/frond.ashfox`.

```ashfox
ashfox 1
sprite frond {
  profile = item;
  canvas = (64px, 64px);
  export resource jade : material { ramp { mode = auto; base = #509a44; preset = organic; } }
  export resource sunlight : material { ramp { mode = auto; base = #ebdc60; preset = warm; } }
  capsule leaf {
    from = (32px, 54px); to = (22px, 12px); radius = 8px;
    material = sunlight;
    shade { form = round; light = top_left; contrast = 3; }
    pattern gradient { axis = y; to_material = jade; dither = false; }
  }
  capsule vein {
    from = (32px, 54px); to = (23px, 16px); radius = 1px;
    material = sunlight;
    shade { form = flat; }
  }
}
```

In the same directory, create `catalog.ashfox` with `ashfox 1` on the first line and `module catalog { import "./frond.ashfox" as quartz_sedge; }` on the second.

Each alias names a new cell in the world flora atlas. Cells follow the standard slots in import order, up to 36 cells total. To replace a standard sprite, supply `assets/sprites/flora/<standard_id>.ashfox` directly. Other sprites stay outside the atlas unless registered. Registration allocates a texture slot and leaves biome placement unchanged.
