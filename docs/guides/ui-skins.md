# Bake UI skins for a game

Use a `game_assets` pack to deliver controls, bitmap labels and their colors together. A game reads the installed JSON and atlas directly. It decides when to show each state.

## Choose the themes

Add this `ui` field to a [workspace pack](workspace.md). Bind the standard button as sprite ID `plate_button` in the same pack.

```json
{
  "ui": {
    "palette": "std/sprite/ui/themes",
    "theme": "dark_gold",
    "themes": [
      { "id": "dark_gold" },
      { "id": "winter", "base": "modern", "spacing": { "gap": 0 },
        "padding": { "button": [0, 18, 0, 18] },
        "ramps": { "accent": ["#101628", "#243750", "#425e91", "#6993be", "#accfe2", "#e0faff"] }
      }
    ],
    "roles": {
      "button": { "sprite": "plate_button", "font": "body", "color": "border.4" }
    },
    "fonts": {
      "body": { "source": "std/sprite/ui/type", "ranges": [[32, 126]],
        "samples": ["장비 🌙"], "fallbacks": ["korean"] },
      "korean": { "source": "std/sprite/ui/hangul" }
    }
  }
}
```

The standard palette provides `dark_gold`, `modern`, `science_fiction` and `medieval`. Standard sprites use dark gold directly. List each shipped theme once and select one of those IDs with `theme`. The example bakes dark gold and winter. Modern supplies winter’s base without adding another set of sprites.

The compiler reads the base first, then replaces each named ramp, spacing value or role padding locally. A ramp keeps the original stop count and uses ascending `#RRGGBB` values. The zero-based name `border.4` selects its fifth stop. A custom control can import the palette module as `skin` and set `ramp = skin.palette.accent;` in a material. Each bound sprite must reach the palette through its imports.

Give a role a local `frame` to choose its normal pose, such as `ready` for the panel. Otherwise the normal pose comes from the idle clip or first frame. Other states use the last frame of each bound clip. Missing references, repeated theme IDs, inheritance cycles, unknown fields, wrong types and padding that leaves no content at minimum size fail the build.

## Read an installed product

Run `ashfox build .ashfoxworkspace` and open the exported pack’s `game-assets/manifest.json`. The optional `uiTokens` record gives the path `ui/tokens.json`, SHA-256 and byte length. Verify the bytes before parsing UTF-8. A pack without `ui` emits neither the record nor the file.

1. Check `version` is 1 and select `themes[defaultTheme]` or another shipped ID. Resolve `atlas` from the game-assets root, then resolve the atlas’s `image` from that same root.
2. Look up `roles.button.states` by `normal`, `hover`, `pressed`, `focused` or `disabled`. Each value directly indexes `sprites` in the atlas. Use the delivered IDs verbatim. The default keeps the original IDs and other themes have distinct sprite owners.
3. Sample `packed` with nearest filtering. Restore the `trim` offset for cropped frames. For a `nineSlice` frame, keep the four corner patches at native size, stretch edges along one axis and fill the center. Multiply all logical pixel coordinates by the final display scale, including the corners.
4. Inset the content by `padding` in top, right, bottom, left order. It defaults to the frame’s content rectangle or four zeros. Keep explicit zeros in padding and `spacing`. All themes share the root `fonts[role.font]` record.

## Bitmap fonts

Select an exported sprite module with `source`. Each `ranges` pair gives inclusive Unicode scalar integers. The build normalizes `samples` and optional static sprite `labels` values to NFC, unions the ranges, removes duplicates and sorts by scalar. It searches the source first, then the listed `fallbacks` font IDs depth first in order. Cycles, missing glyphs, invalid ranges and budget overruns fail the build. `pageSize` defaults to 256 and accepts powers of two from 16 to 2048.

The standard faces are original Ashfox pixel drawings under the repository license. `type` covers printable ASCII, arrows and 🌙. `hangul` composes the 11,172 modern syllables from initial, medial and final masks. Only requested glyphs are baked. `hud_font` and `damage_font` cover digits and `+-.%`. In your own module, declare a `face` design with `baseline`, `descent`, `line`, `colors` and optional one-pixel tightening pairs in `kern`. Name each design by decimal scalar, such as `u65`, and supply `advance`, `top` and `rows`. Dots are transparent and digits index colors.

Look up NFC text by scalar in `glyphs`. Match `pages[page]` to a manifest `sharedTextures` path. Sample only the top-left-origin `rect` with nearest filtering, excluding the two replicated gutter pixels. Set the baseline at line top plus `baseline`. Add the pair’s `kerning` adjustment `adjust` before drawing at `(pen x + bearing.x, baseline y - bearing.y)`. Move by `advance` even for spaces without rectangles. `ascent`, `descent` and the baseline step `lineAdvance` use pixels. Scale all coordinates together. The host handles wrapping, bidirectional layout and complex shaping.

## Try two scales

From the repository root, build the sample pack with the compiled CLI. Both examples read the exported `game-assets` directory directly.

```sh
skins=packages/library/assets/sprites/ui/skins
ASHFOX_REAL_EXPORT_DIR=$(node "$skins/build-pack.mjs" apps/cli/dist/ashfox.cjs)
export ASHFOX_REAL_EXPORT_DIR
cargo run --locked --manifest-path packages/library/sdk/bevy/examples/Cargo.toml --bin skins -- modern
```

Serve `packages/library/assets/sprites/ui/skins` over HTTP and open `index.html?modern` for the canvas example. Omit the query or the Rust argument for the default. Both examples show a slot, gauge and five button states inside a panel at 1× and 2×. The Bevy example uses native UI image nodes and nine-slicing.
